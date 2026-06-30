// Claude Usage — GNOME Shell 패널 확장 (단순 주기 폴링 / "그냥 켜져있는 프로그램")
//
// 동작: POLL_SECONDS 마다 한 번 usage 를 가져와 패널에 표시한다. 그게 전부다.
//   - 실시간성 불필요 → 5분 간격이면 충분하고, 호출도 시간당 ~12회로 가볍다.
//   - 항상 보인다(유휴 숨김 없음). 한 번 받은 값은 계속 떠 있다.
//   - 일시적 실패(레이트리밋·네트워크)는 무시하고 마지막 정상값을 유지 → 깜빡이지 않음.
//     (값을 한 번도 못 받은 콜드스타트에서만 '…' 표시)
//   - 토큰 만료 같은 지속적 인증 실패만 빨간 ⚠ 로 알린다.
//   - 패널 라벨은 표시값(1% 단위)이 실제로 바뀔 때만 다시 그린다.
//
// 데이터: api.anthropic.com/api/oauth/usage (Claude Code `/usage` 와 동일)
// 인증:   ~/.claude/.credentials.json 의 claudeAiOauth.accessToken (Claude Code 가 자동 갱신)
//         토큰은 argv 가 아니라 curl 설정(stdin, `-K -`)으로 넘겨 /proc·ps 노출을 막는다.
//
// 안정성 주석: 확장은 gnome-shell 프로세스 안에서 직접 돈다. 비동기/타이머 콜백이 파괴된
//   위젯을 건드리면 셸 전체가 죽을 수 있으므로, 모든 콜백은 _destroyed 가드를 통과한
//   뒤에만 위젯에 손을 댄다. 생명주기 위험은 단 하나 — 반복 타이머 + 진행 중 fetch —
//   둘 다 stop()에서 확실히 정리한다.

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

const POLL_SECONDS = 300;         // 폴링 간격 (5분 — 실시간 불필요, 호출 가볍게)
const CURL_TIMEOUT = '15';        // curl --max-time (초)

const GLYPH = '⟠';                // 패널 라벨 접두 글리프
const COLOR_ERROR = '#e06c75';    // 인증 오류 상태 (빨강)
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
// 반환 kind: 'ok'(+data) | 'auth' | 'transient'
//   ok:        정상 데이터
//   auth:      authentication_error 등 — 토큰 만료/로그인 필요 (지속적 → 알림)
//   transient: 429·비-JSON·형식 불일치 — 일시적 → 무시하고 마지막 값 유지
function classifyResponse(stdout) {
    let data;
    try {
        data = JSON.parse(stdout);
    } catch (_e) {
        return {kind: 'transient'};   // 비-JSON(프록시 HTML 등)
    }
    if (data?.error)
        return {kind: data.error.type === 'authentication_error' ? 'auth' : 'transient'};
    if (data?.five_hour)
        return {kind: 'ok', data};
    return {kind: 'transient'};
}

const ClaudeUsageIndicator = GObject.registerClass(
class ClaudeUsageIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Claude Usage', false);

        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._pollId = 0;           // 반복 폴링 타이머
        this._fetchInFlight = false; // 진행 중 fetch 중복 방지
        this._lastLabel = null;     // 1%-가드: 직전 표시 문자열
        this._hasValue = false;     // 한 번이라도 정상값을 받았는가 (콜드스타트 판별)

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
            if (!this._destroyed)
                this._doFetch();
        });
        this.menu.addMenuItem(refreshItem);
    }

    // ── 시작 / 정리 ────────────────────────────────────────────────
    start() {
        this.visible = true;
        this._doFetch();            // 켜자마자 한 번
        this._pollId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
                if (!this._destroyed)
                    this._doFetch();
                return GLib.SOURCE_CONTINUE;   // 계속 반복
            });
    }

    stop() {
        // 가장 먼저 가드를 세워, 정리 도중·이후에 도착하는 콜백이 위젯을 못 건드리게.
        this._destroyed = true;
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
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

        const token = readToken();
        if (!token) {
            this._onAuthFail('토큰 없음 (.credentials.json)');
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
            this._onTransient();    // curl 실행 실패도 일시적 취급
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
            if (r.kind === 'ok') {
                this._update(r.data);
                this._hasValue = true;
            } else if (r.kind === 'auth') {
                this._onAuthFail('인증 오류 (토큰 만료?)');
            } else {
                this._onTransient();
            }
        });
    }

    // 지속적 인증 실패: 항상 빨간 ⚠ 로 알린다 (토큰 만료/로그인 필요).
    _onAuthFail(msg) {
        this._hasValue = false;
        this._setError(`${GLYPH} ⚠`, COLOR_ERROR, msg,
            '~/.claude 에서 Claude Code 로그인 상태 확인');
    }

    // 일시적 실패(429·네트워크 등): 값이 있으면 그대로 두고(깜빡임 방지),
    // 한 번도 못 받았으면 콜드스타트 '…' 만 보여준다. 다음 폴링에서 자연 복구.
    _onTransient() {
        if (this._hasValue)
            return;
        this._setError(`${GLYPH} …`, '', '연결 중…',
            '다음 갱신에서 자동으로 다시 시도합니다');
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
