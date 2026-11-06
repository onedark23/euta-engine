# @euta/mcp-server

euta 엔진의 **stdio MCP 서버**. AI(Claude Code · Codex)가 테스트 스크립트를 검증·실행하고 결과를 조회하며, 브라우저 세션을 한 스텝씩 조작해 YAML 스크립트로 내보낼 수 있다. 설계와 도구 형태: `euta-workspace/40.설계/ADR_008_MCP-서버-도구-설계.md`.

## 빌드

```bash
cd euta-engine
pnpm install && pnpm -r build
pnpm euta install-browsers          # 처음 한 번 (chromium)
```

진입점: `packages/mcp-server/dist/index.js` (bin `euta-mcp`, 또는 `euta mcp`).

## 등록

MCP 호스트는 작업 폴더를 보장하지 않으므로 **경로는 모두 절대 경로**로 준다. secrets 파일은 레포 밖에 둔다.

### Claude Code

```bash
claude mcp add euta \
  -e EUTA_RUNS_DIR=/abs/path/euta-runs \
  -e EUTA_SECRETS_FILE=/abs/path/outside-repo/secrets.json \
  -- node /abs/path/euta-engine/packages/mcp-server/dist/index.js
```

긴 `run_script` 가 끊기면 Claude Code 를 `MCP_TOOL_TIMEOUT=600000` 로 실행한다.

### Codex

```bash
codex mcp add euta \
  --env EUTA_RUNS_DIR=/abs/path/euta-runs \
  --env EUTA_SECRETS_FILE=/abs/path/outside-repo/secrets.json \
  -- node /abs/path/euta-engine/packages/mcp-server/dist/index.js
```

또는 `~/.codex/config.toml`:

```toml
[mcp_servers.euta]
command = "node"
args = ["/abs/path/euta-engine/packages/mcp-server/dist/index.js"]
env = { EUTA_RUNS_DIR = "/abs/path/euta-runs", EUTA_SECRETS_FILE = "/abs/path/outside-repo/secrets.json" }
startup_timeout_sec = 20
tool_timeout_sec = 600   # run_script 는 수십 초 걸릴 수 있다
```

## 설정

| 변수 / 인자 | 의미 | 기본 |
|---|---|---|
| `EUTA_RUNS_DIR` / `--runs-dir` | 실행 결과·`index.sqlite` 위치 | `<cwd>/runs` |
| `EUTA_BASELINE_DIR` / `--baseline-dir` | 시각 비교 기준 이미지 폴더 | 스크립트 폴더 기준 |
| `EUTA_SECRETS_FILE` / `--secrets` | secrets 파일 (JSON 또는 .env) | 없음 |
| `EUTA_RUN_HEADLESS` | `run_script` 기본 headless | `true` |
| `EUTA_SESSION_HEADLESS` | 탐색 세션 기본 headless (기본은 창을 띄워 사용자가 지켜봄) | `false` |
| `EUTA_STEP_IMAGE` | `session_step` 스크린샷 첨부: `none` · `on-failure` · `always` | `on-failure` |
| `EUTA_APP_EVENTS_URL` · `EUTA_APP_EVENTS_TOKEN` | 데스크톱 앱으로 이벤트 전달 (loopback 만) | 끔 |

그 밖의 환경변수는 스크립트의 `${env.*}` 와 `${secrets.*}` 대체값(같은 이름)으로 쓰인다.

## secrets

- 스크립트·스텝에는 `${secrets.NAME}` 참조만 쓴다. 값은 서버 설정(secrets 파일 → 같은 이름 환경변수)에서만 오고, 모든 도구 결과에서 `***` 로 가려진다. AI 에게 값을 알려 줄 필요가 없다.
- 자격증명처럼 보이는 이름(`*PASSWORD*`, `*TOKEN*`, `*SECRET*`, `*API_KEY*` …)을 `${env.X}` 로 참조하면 실행 전에 거부된다 — `${env.*}` 는 마스킹되지 않기 때문이다.

## 도구

실행형: `validate_script` · `run_script` · `list_runs` · `get_run` · `get_screenshot` · `get_artifact` · `get_schema`
탐색형: `session_open` · `session_step` · `session_snapshot` · `session_screenshot` · `session_export` · `session_close`
선택자 점검(읽기 전용): `get_page_map`(실행의 단계별 DOM 스냅샷 → 화면별 접근성 트리) · `check_script_targets`(스크립트 대상을 실행 화면에 대 단계별 ok/missing/ambiguous/… + 후보) — 쓰기 전에 지도, 실행 전에 점검
리소스: `euta://schema/script.json` · `euta://docs/dsl-cheatsheet` · `euta://examples/*.yaml`

로그는 stderr 로만 나간다(stdout 은 MCP 채널). 클라이언트가 끊기거나 SIGINT/SIGTERM 을 받으면 열린 세션을 모두 닫고(증거 파일 정리) 종료한다.

## 프로세스 내 사용 (`@euta/mcp-server/tools`)

도구 로직은 전송 계층과 분리된 `src/tools.ts` 에 있다. `createEutaToolHandlers(config, { workDir, onRunStarted, writeRoot })` 가 도구 목록(이름 · 설명 · zod raw shape · handler)과 `SecretGuard` 를 돌려준다. stdio 서버(`server.ts`)와 데스크톱 앱의 Agent SDK 도구 서버가 같은 핸들러를 쓴다. 모든 결과 텍스트는 SecretGuard 를 거친다(ADR-008 §4, ADR-015).
