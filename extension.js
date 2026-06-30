// Claude Usage — GNOME Shell 패널 확장 (이벤트 기반 / "배터리식")
//
// 동작: 타이머 폴링 없음. Claude Code 가 실제로 동작할 때만(=세션 jsonl 이 써질 때만)
//       Gio.FileMonitor(커널 inotify, 폴링 0)가 감지해 usage 를 가져온다.
//   - 유휴 후 첫 활동 → 즉시 fetch (leading, 즉각 반영)
//   - 연속 활동 중   → 최대 COOLDOWN 간격으로만 fetch
//   - 활동이 멎으면  → TRAILING 후 마지막 한 번 fetch (갱신된 서버값 확정)
//   - IDLE_HIDE 동안 활동 없으면 패널에서 숨김. 쓰기 시작하면 즉시 다시 나타남.
//   - 패널 라벨은 표시값(1% 단위)이 실제로 바뀔 때만 다시 그림.
//
// 데이터: api.anthropic.com/api/oauth/usage (Claude Code `/usage` 와 동일)
// 인증:   ~/.claude/.credentials.json 의 claudeAiOauth.accessToken (Claude Code 가 자동 갱신)
//         토큰은 argv 가 아니라 curl 설정(stdin, `-K -`)으로 넘겨 /proc·ps 노출을 막는다.
//
// 안정성 주석: 확장은 gnome-shell 프로세스 안에서 직접 돌기 때문에, 비동기/타이머/모니터
//   콜백이 파괴된 위젯을 건드리면 셸 전체가 죽을 수 있다. 모든 콜백은 _destroyed 가드를
//   통과한 뒤에만 위젯에 손을 댄다.

import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const HOME = GLib.get_home_dir();
const CRED_PATH = GLib.build_filenamev([HOME, '.claude', '.credentials.json']);
const PROJECTS_DIR = GLib.build_filenamev([HOME, '.claude', 'projects']);

const COOLDOWN_MS = 30000;        // 연속 활동 중 fetch 최소 간격 (비공식 엔드포인트라 보수적으로)
const TRAILING_MS = 6000;         // 마지막 활동 후 최종 fetch 까지 대기
const IDLE_HIDE_SECONDS = 180;    // 이 시간 동안 활동 없으면 패널에서 숨김
const CURL_TIMEOUT = '15';        // curl --max-time (초)
const RATE_LIMIT_BACKOFF_MS = 60000;  // 429 수신 후 추가 호출 억제 시간 (윈도우 미공개 → 추정값)

const GLYPH = '⟠';                // 패널 라벨 접두 글리프
const COLOR_ERROR = '#e06c75';    // 에러 상태 (빨강)
const COLOR_HIGH = '#e06c75';     // 사용률 ≥80% (빨강) — 의미상 에러와 별개라 분리
const COLOR_WARN = '#e5c07b';     // 사용률 ≥50% (노랑)
const THRESHOLD_HIGH = 80;        // 빨강 임계 사용률 %
const THRESHOLD_WARN = 50;        // 노랑 임계 사용률 %

function readToken() {
    try {
        const [ok, contents] = GLib.file_get_contents(CRED_PATH);
        if (!ok)
            return null;
        const data = JSON.parse(new TextDecoder().decode(contents));
        return data?.claudeAiOauth?.accessToken ?? null;
    } catch (_e) {
        return null;
    }
}

function fmtReset(iso) {
    if (!iso)
        return '?';
    const t = GLib.DateTime.new_from_iso8601(iso, null);
    if (!t)
        return '?';
    return t.to_local().format('%m/%d %H:%M');
}

function rounded(v) {
    return Math.round(v ?? 0);
}

// 응답 본문을 분류한다 (순수 함수 — 네트워크/위젯 의존 0, 오프라인 테스트 가능).
// 반환 kind: 'ok'(+data) | 'rate_limit' | 'auth' | 'bad'
//   rate_limit: 429 (토큰 정상, 요청 과다) — 잠시 후 자동 재시도
//   auth:       authentication_error 등 (토큰 만료/로그인 필요)
//   bad:        비-JSON(프록시 HTML 등)·형식 불일치 — 네트워크 문제로 취급
function classifyResponse(stdout) {
    let data;
    try {
        data = JSON.parse(stdout);
    } catch (_e) {
        return {kind: 'bad'};
    }
    if (data?.error)
        return {kind: data.error.type === 'rate_limit_error' ? 'rate_limit' : 'auth'};
    if (data?.five_hour)
        return {kind: 'ok', data};
    return {kind: 'bad'};
}

const ClaudeUsageIndicator = GObject.registerClass(
class ClaudeUsageIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Claude Usage', false);

        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._monitors = [];
        this._watched = new Set();  // 모니터 중복 방지(같은 폴더 이중 감시 차단)
        this._idleId = 0;
        this._trailingId = 0;
        this._retryId = 0;          // 백오프 종료 후 자가복구 1회 재시도 타이머
        this._lastFetchMs = 0;      // 마지막 fetch 시각 (monotonic ms)
        this._backoffUntilMs = 0;   // 이 시각 전까지는 fetch 억제 (429 백오프)
        this._fetchInFlight = false; // 진행 중 fetch 중복 방지
        this._lastLabel = null;     // 1%-가드: 직전 표시 문자열

        this._label = new St.Label({
            text: `${GLYPH} …`,
            yAlign: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);

        const infoOpts = {reactive: false, can_focus: false};
        this._fiveHourItem = new PopupMenu.PopupMenuItem('5시간 세션  …', infoOpts);
        this._weeklyItem = new PopupMenu.PopupMenuItem('주간 전체  …', infoOpts);
        this._opusItem = new PopupMenu.PopupMenuItem('주간 Opus  …', infoOpts);
        this._sonnetItem = new PopupMenu.PopupMenuItem('주간 Sonnet  …', infoOpts);
        this._updatedItem = new PopupMenu.PopupMenuItem('업데이트  …', infoOpts);

        this.menu.addMenuItem(this._fiveHourItem);
        this.menu.addMenuItem(this._weeklyItem);
        this.menu.addMenuItem(this._opusItem);
        this.menu.addMenuItem(this._sonnetItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._updatedItem);

        const refreshItem = new PopupMenu.PopupMenuItem('지금 새로고침');
        refreshItem.connect('activate', () => {
            if (this._destroyed)
                return;
            this._backoffUntilMs = 0;   // 사용자가 직접 누른 건 백오프 무시하고 즉시 시도
            this._doFetch();
        });
        this.menu.addMenuItem(refreshItem);
    }

    // ── 시작 / 정리 ────────────────────────────────────────────────
    start() {
        this._setupMonitors();
        // 최근에 쓰던 중이었다면(셸 재시작 등) 바로 보여주고, 아니면 숨긴 채 대기.
        if (this._recentActivity(IDLE_HIDE_SECONDS)) {
            this.visible = true;
            this._doFetch();
            this._resetIdleTimer();
        } else {
            this.visible = false;
        }
    }

    stop() {
        // 가장 먼저 가드를 세워, 정리 도중·이후에 도착하는 콜백이 위젯을 못 건드리게.
        this._destroyed = true;

        for (const m of this._monitors)
            m.cancel();
        this._monitors = [];
        this._watched.clear();

        if (this._idleId) {
            GLib.Source.remove(this._idleId);
            this._idleId = 0;
        }
        if (this._trailingId) {
            GLib.Source.remove(this._trailingId);
            this._trailingId = 0;
        }
        if (this._retryId) {
            GLib.Source.remove(this._retryId);
            this._retryId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    // ── 파일 모니터 (inotify) ──────────────────────────────────────
    _setupMonitors() {
        const base = Gio.File.new_for_path(PROJECTS_DIR);
        this._addMonitor(base, true);   // 새 프로젝트 폴더 생성 감시
        try {
            const e = base.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = e.next_file(null)) !== null) {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    this._addMonitor(base.get_child(info.get_name()), false);
            }
            e.close(null);
        } catch (_e) {
            // projects 디렉토리가 아직 없을 수 있음 — base 모니터가 생성 시 잡음
        }
    }

    _addMonitor(file, isBase) {
        if (this._destroyed)
            return;
        const path = file.get_path();
        if (path && this._watched.has(path))
            return;                 // 이미 감시 중 — 이중 모니터 방지

        let mon;
        try {
            mon = file.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        } catch (_e) {
            return;
        }
        mon.set_rate_limit(2000);   // 내장 1차 합치기
        mon.connect('changed', (_m, f, _other, evt) => {
            if (this._destroyed)
                return;
            if (isBase) {
                // 새 프로젝트 폴더가 생기면 그 폴더도 감시 대상에 추가
                if (evt === Gio.FileMonitorEvent.CREATED &&
                    GLib.file_test(f.get_path(), GLib.FileTest.IS_DIR))
                    this._addMonitor(f, false);
                return;
            }
            if (!f.get_basename().endsWith('.jsonl'))
                return;
            this._onActivity();
        });
        this._monitors.push(mon);
        if (path)
            this._watched.add(path);
    }

    // ── 활동 → fetch 스케줄 (leading + cooldown + trailing) ─────────
    _onActivity() {
        if (this._destroyed)
            return;
        this.visible = true;
        this._resetIdleTimer();

        const nowMs = GLib.get_monotonic_time() / 1000;
        if (nowMs - this._lastFetchMs >= COOLDOWN_MS)
            this._doFetch();        // leading: 즉각 반영

        // trailing: 마지막 활동 후 한 번 더(갱신된 서버값 확정)
        if (this._trailingId)
            GLib.Source.remove(this._trailingId);
        this._trailingId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRAILING_MS, () => {
            this._trailingId = 0;
            if (!this._destroyed)
                this._doFetch();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resetIdleTimer() {
        if (this._idleId)
            GLib.Source.remove(this._idleId);
        this._idleId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, IDLE_HIDE_SECONDS, () => {
            this._idleId = 0;
            if (!this._destroyed)
                this.visible = false;   // 유휴 → 패널에서 숨김
            return GLib.SOURCE_REMOVE;
        });
    }

    // projects 하위 jsonl 중 maxSeconds 이내 수정된 게 있는지 (start 시 1회).
    _recentActivity(maxSeconds) {
        const base = Gio.File.new_for_path(PROJECTS_DIR);
        let newest = 0;
        try {
            const e = base.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = e.next_file(null)) !== null) {
                if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                    continue;
                const sub = base.get_child(info.get_name());
                const e2 = sub.enumerate_children(
                    'standard::name,time::modified',
                    Gio.FileQueryInfoFlags.NONE, null);
                let i2;
                while ((i2 = e2.next_file(null)) !== null) {
                    if (!i2.get_name().endsWith('.jsonl'))
                        continue;
                    const m = i2.get_attribute_uint64('time::modified');
                    if (m > newest)
                        newest = m;
                }
                e2.close(null);
            }
            e.close(null);
        } catch (_e) {
            return false;
        }
        if (newest === 0)
            return false;
        const nowSec = GLib.get_real_time() / 1e6;
        return (nowSec - newest) < maxSeconds;
    }

    // ── fetch & 렌더 ───────────────────────────────────────────────
    _setLabel(text, color) {
        if (this._destroyed || text === this._lastLabel)
            return;                 // 1%-가드: 표시값 변화 없으면 repaint 생략
        this._lastLabel = text;
        this._label.text = text;
        this._label.style = color ? `color: ${color}; font-weight: bold;` : '';
    }

    // 비정상 상태 표시. labelText/color 로 패널 글리프를, msg/hint 로 메뉴 2줄을 그린다.
    _setError(labelText, color, msg, hint) {
        if (this._destroyed)
            return;
        this._setLabel(labelText, color);
        this._fiveHourItem.label.text = msg;
        this._weeklyItem.label.text = hint;
        this._opusItem.visible = false;
        this._sonnetItem.visible = false;
    }

    _doFetch() {
        if (this._destroyed || !this._cancellable)
            return;
        if (this._fetchInFlight)
            return;                 // 진행 중인 요청이 있으면 새로 띄우지 않음
        const nowMs = GLib.get_monotonic_time() / 1000;
        if (nowMs < this._backoffUntilMs)
            return;                 // 429 백오프 중 — 호출 억제 (패널엔 이미 ⏳ 표시)
        this._lastFetchMs = nowMs;

        const token = readToken();
        if (!token) {
            this._setError(`${GLYPH} ⚠`, COLOR_ERROR,
                '토큰 없음 (.credentials.json)',
                '~/.claude 에서 Claude Code 로그인 상태 확인');
            return;
        }

        let proc;
        try {
            // 토큰은 argv 에 노출되지 않도록 curl 설정(stdin, `-K -`)으로 전달.
            proc = Gio.Subprocess.new(
                ['curl', '-s', '--max-time', CURL_TIMEOUT, '-K', '-', USAGE_URL],
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE);
        } catch (_e) {
            this._setError(`${GLYPH} ⚠`, COLOR_ERROR,
                'curl 실행 실패', 'curl 이 설치돼 있는지 확인');
            return;
        }

        this._fetchInFlight = true;
        const config = `header = "Authorization: Bearer ${token}"\n`;
        proc.communicate_utf8_async(config, this._cancellable, (p, res) => {
            // 응답이 도착했을 땐 이미 disable 됐을 수 있다 — 위젯 접근 전 반드시 가드.
            let stdout;
            try {
                [, stdout] = p.communicate_utf8_finish(res);
            } catch (_e) {
                this._fetchInFlight = false;
                return;             // 취소됨(disable 등) — 무시
            }
            this._fetchInFlight = false;
            if (this._destroyed)
                return;

            const r = classifyResponse(stdout);
            switch (r.kind) {
            case 'ok':
                this._update(r.data);
                break;
            case 'rate_limit':
                // 토큰은 정상 — 단지 호출 과다. 빨강 ⚠ 대신 노랑 ⏳ 로 구분하고 백오프.
                this._backoffUntilMs = GLib.get_monotonic_time() / 1000 + RATE_LIMIT_BACKOFF_MS;
                this._setError(`${GLYPH} ⏳`, COLOR_WARN,
                    '요청 과다 — 잠시 후 자동 재시도',
                    '레이트리밋(토큰 정상). 곧 자동으로 다시 시도합니다.');
                // 자가복구: 백오프가 끝나면 활동이 없어도 한 번 스스로 다시 시도해
                // 한도가 풀렸는데 ⏳ 가 그대로 남는 것을 방지.
                if (this._retryId)
                    GLib.Source.remove(this._retryId);
                this._retryId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, RATE_LIMIT_BACKOFF_MS + 1000, () => {
                        this._retryId = 0;
                        if (!this._destroyed && this.visible)
                            this._doFetch();
                        return GLib.SOURCE_REMOVE;
                    });
                break;
            case 'auth':
                this._setError(`${GLYPH} ⚠`, COLOR_ERROR,
                    '인증 오류 (토큰 만료?)',
                    '~/.claude 에서 Claude Code 로그인 상태 확인');
                break;
            default:
                this._setError(`${GLYPH} ⚠`, COLOR_ERROR,
                    '응답 오류 (네트워크?)', '잠시 후 다시 시도하세요');
            }
        });
    }

    // 주간 모델별 항목(Opus/Sonnet): 값이 있으면 채워 보이고, null 이면 숨긴다.
    _setOptionalItem(item, name, val, resets_at) {
        if (val != null) {
            item.label.text =
                `주간 ${name}   ${rounded(val)}% 사용   ·   리셋 ${fmtReset(resets_at)}`;
            item.visible = true;
        } else {
            item.visible = false;
        }
    }

    _update(d) {
        if (this._destroyed)
            return;
        const fh = d.five_hour?.utilization ?? 0;
        const wk = d.seven_day?.utilization ?? 0;
        const opus = d.seven_day_opus?.utilization;
        const son = d.seven_day_sonnet?.utilization;

        // 표시는 "사용률 %" = utilization (0%에서 시작해 올라감, Claude Code /usage 와 동일).
        const maxU = Math.max(fh, wk, opus ?? 0, son ?? 0);
        let color = '';            // 임계 미만: 테마 기본색
        if (maxU >= THRESHOLD_HIGH)
            color = COLOR_HIGH;
        else if (maxU >= THRESHOLD_WARN)
            color = COLOR_WARN;
        this._setLabel(`${GLYPH} ${rounded(fh)}% · ${rounded(wk)}%`, color);

        this._fiveHourItem.label.text =
            `5시간 세션   ${rounded(fh)}% 사용   ·   리셋 ${fmtReset(d.five_hour?.resets_at)}`;
        this._weeklyItem.label.text =
            `주간 전체   ${rounded(wk)}% 사용   ·   리셋 ${fmtReset(d.seven_day?.resets_at)}`;

        this._setOptionalItem(this._opusItem, 'Opus', opus, d.seven_day_opus?.resets_at);
        this._setOptionalItem(this._sonnetItem, 'Sonnet', son, d.seven_day_sonnet?.resets_at);

        const now = GLib.DateTime.new_now_local().format('%H:%M:%S');
        this._updatedItem.label.text = `업데이트  ${now}  (숫자=사용률 %)`;
    }
});

export default class ClaudeUsageExtension extends Extension {
    enable() {
        this._indicator = new ClaudeUsageIndicator();
        Main.panel.addToStatusArea('claude-usage', this._indicator, 1, 'center');
        this._indicator.start();
    }

    disable() {
        if (this._indicator) {
            this._indicator.stop();
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
