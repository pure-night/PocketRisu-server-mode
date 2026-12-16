# 구조

## 원래 구조와 바꾼 점

| 부분 | 원래 PocketRisu | 서버 모드 |
|---|---|---|
| DB의 주인 | 브라우저 메모리(`DBState.db`), 서버는 저장소 | 서버가 기준. 코어와 각 브라우저는 서버 사본을 들고 패치로 맞춤 |
| 생성 파이프라인 | 브라우저의 `sendChat` | 서버 코어의 `sendChat` (같은 코드) |
| 플러그인 | 브라우저 sandbox iframe | 코어에서도 로드. 생성 훅은 코어에서 돎 |
| 서버 → 브라우저 알림 | 없음 | SSE `/api/core/events` |
| 클라이언트를 닫으면 | 생성 중단 | 서버가 끝까지 처리 |

핵심은 **처리를 서버로 옮기되 Risu 코드를 새로 짜지 않는 것**입니다. 코어는 전체 앱을 마운트하지 않고 부팅하며, 기존 헤드리스 Chromium 안에 입력창 없는 채팅 표시 영역을 둡니다.

## 구성 요소

### 코어 (`core.html`, `src/core.ts`, `src/ts/core/`)

- 서버 안의 화면 없는 Chromium이 `http://localhost:6001/core.html`을 엽니다. 아무도 이 페이지를 보지 않습니다.
- `src/core.ts`: `loadCoreData()`로 DB를 읽고 플러그인을 로드합니다. `RISU_PLUGIN_SERVER_UI=1`이면 코어 인증 후 `chatDisplay.svelte.ts`가 표시를 담당합니다. 두 번째 브라우저나 `DefaultChatScreen`의 입력창·초안 처리·자동 번역은 시작하지 않습니다.
- `coreRunner.ts`: 명령 처리. 채팅을 서버에서 다시 읽고 → 사용자 메시지 추가 → `sendChat` → 채팅 저장. **직렬 대기열**이라 생성은 한 번에 하나씩입니다.
  - 재생성·이어쓰기(`mode: reroll | continue`), 정지(원래의 8초 유예 뒤 강제 종료), 프롬프트 미리보기
  - 입력 편집 훅은 명시적 중단 신호를 받으면 해당 콜백 대기만 끝냅니다. 늦은 반환은 다음 훅이나 메시지 추가로 이어지지 않습니다. 입력 저장 전 중단은 `409`와 `state: aborted`로 응답하고 제출한 초안을 유지합니다. 플러그인이 별도로 시작한 작업은 취소하지 않습니다.
  - 채팅 안의 버튼·폼(`risu-trigger`, `risu-btn`, `risu-form`)도 `mode: trigger` 작업으로 코어에서 실행합니다. Node 클라이언트는 연결을 확인할 수 없으면 안내하고 멈춥니다. 로컬 Lua로 전환하거나 자동 재전송하지 않습니다.
  - 작업 중 스크립트가 띄우는 창(Lua `alertNormal`·`alertInput`·`alertSelect`·`alertConfirm`, 버튼 작업에서는 `alertError`도)은 클라이언트가 접속해 있으면 클라이언트에 보여 주고 답을 기다립니다. 클라이언트가 없거나 기다리는 중에 모두 끊기면 빈 답으로 닫힙니다. 정지해도 닫힙니다. 보내기 작업의 오류 창은 작업 오류로 따로 알립니다
  - 작업이 끝난 뒤 플러그인이 채팅이나 DB를 고쳐도(에셋메이드 일러스트 등) 코어의 저장 루프가 저장합니다. 시간 제한은 없습니다
  - 플러그인 목록·권한·사용 중인 저장 키가 바뀌면 플러그인을 다시 로드합니다. 재로드가 예외로 실패하면 그 요청은 생성 전에 중단합니다. 재로드 후 1초 대기는 외부 스크립트의 모든 비동기 초기화 완료를 뜻하지 않습니다.
- `coreEnv.ts`: 보이지 않는 탭에서는 Chromium이 `requestAnimationFrame`을 돌리지 않아 채팅 로드가 멈췄기 때문에 rAF를 타이머로 대체합니다.
- 코어 판별은 `coreFlag.ts`의 `isCoreRuntime()` 하나로 합니다. 같은 코드가 브라우저에서는 클라이언트, 코어에서는 서버 역할을 합니다.

### 서버 중계 (`server/node/core-host.cjs`)

- 코어 키(`save/__core_key`)로 코어를 인증합니다. 코어의 요청에는 `x-core-key`가 붙습니다.
- 코어 ↔ 서버: WebSocket `/api/core/ws`
  - 서버 → 코어: `hello_ack`(`sseClients` 초기 연결 기기 수 포함), `sse-clients`(SSE 기기 접속·단절 시 실시간 수 전파), `active-chat`(인증 직후 및 선택 저장 시), `send`, `batch`, `stop`, `preview`, `cancel-preview`(120초가 지나 만료된 미리보기의 요청 ID), `db-etag`(접속 직후 현재 DB 버전), 권한 상태 변경, DB·채팅 변경 방송
  - 코어 → 서버: `job`(시작·종료·오류, 성공한 비-트리거 생성 종료 시에만 완료음·알림용 `generated`/`elapsedMs`/`character`와 P3 `translated`/`translationError`/`failedTranslationMessageIds`/`emotionError`/`ttsError` 포함), `input-saved`(사용자 메시지 저장 확인), `stream`(300ms 단위), `request-status`(허용 목록으로 정제된 진행 메타데이터), `emotion`(허용 목록으로 정제된 방별 `CharEmotion`/`imggen` 이력), `tts`(실시간 기기 합성/오디오 재생 신호), `permission-request`, `preview-result`, `core-alert` / `core-alert-resolved`
  - 내부 연결이 끊기면 최대 10초간 재연결을 기다립니다. `hello`와 `hello_ack`에서 작업 ID를 대조해 같은 코어가 보관한 입력 저장·종료 이벤트를 다시 전달합니다. 새 코어에 없는 작업이나 유예 시간을 넘긴 작업은 오류로 표시하고 자동 재전송하지 않습니다. 코어 재시작이나 유예 만료 시 서버에 남아 있던 진행 상태(`activeRequestStatuses`)도 정리합니다. 클라이언트의 HTTP·SSE 연결 종료와는 별개입니다.
- 브라우저용 HTTP:
  - `POST /api/core/send` · `POST /api/core/stop` · `GET /api/core/status`(실행 중 진행 상태 `requestStatuses` 및 방별 감정·이미지 상태 `emotions` 포함, 과거 작업의 `generated` 완료 신호 및 과거 `tts`는 미포함)
  - `GET /api/core/events` (SSE): `job`, `stream`, `request-status`, `emotion`, `tts`(실시간 연결 중에만 전달·재접속 재생 없음), `chat-updated`, `db-patch`, `asset-manifest`, `plugin-storage`, `permission-request` / `permission-resolved`, `core-alert` / `core-alert-resolved`. 15초마다 ping을 보냅니다. 신규 연결 시 진행 중인(비-종료) `request-status`와 최신 `emotions`만 재생합니다.
  - `POST /api/core/tts-audio`(코어 키 전용, 연결된 SSE 기기가 없으면 저장을 건너뜀) · `GET /api/core/tts/:clipId`(단기 60초 TTL·최대 8건 메모리 클립, 인증 필요)
  - `POST /api/core/permission-answered`, `POST /api/core/alert-answer`(먼저 온 답 하나만 씀), `POST /api/core/preview`(시험용)
- `server.cjs`의 `/core.html` 라우트는 index와 같은 전역값(`__PATCH_SYNC__`, `__NODE__`)을 넣어 줍니다.

### 코어 실행기 (`server/node/core-launcher.cjs`)

- 서버가 시작되면 Chromium을 `--remote-debugging-pipe`로 띄우고 코어 키를 넘깁니다.
- 죽으면 2·5·15·30·60초 간격으로 다시 띄우고, 5분 동안 안정되면 간격을 초기화합니다.
- 90초 안에 코어가 접속하지 않거나, 30초마다 하는 페이지 응답 검사가 3번 연속 실패해도 다시 띄웁니다.
- `localhost`로 여는 이유: 플러그인의 Vertex 토큰 서명이 `crypto.subtle`을 써서 보안 출처가 필요합니다.

### 클라이언트 (`src/ts/core/coreClient.ts` 외)

- 보내기·정지·재생성은 `coreClient`가 서버로 보냅니다. 전송 직전 `flushSaves()`가 실패하거나 제출할 초안을 저장하지 못하면 생성 요청을 보내지 않습니다.
- SSE로 생성 상태와 채팅 갱신을 받습니다. 탭에 돌아오면 코어 상태를 다시 묻고, 끊긴 SSE를 다시 붙입니다.
- 코어가 생성 중이거나 최신 본문을 다시 받는 중인 채팅은 클라이언트가 자동저장하지 않습니다. 조회 실패 시에도 차단을 유지하고 다음 상태 조회와 전송 직전에 다시 시도합니다.
- **진행 표시와 완료음·알림 (P2):**
  - `request.ts`는 `requestChatData` 재시도·fallback 분기에서 `retrying`/`retryAttempt`를 실제 발행하고(`requestModelPreset`의 중복 발행 및 조기 `failed` 종료 방지), `isCoreRuntime()`의 일반 모델·플러그인 공급자 경로에서도 호출 계약·스트림 청크·재시도 정책·비서버 동작을 바꾸지 않고 모델명·단계·이용 가능한 스트림/본문 토큰·속도를 `requestStatuses`에 기록합니다.
  - `coreRunner.ts`가 `requestStatuses`를 구독해 모델명(`label`)·단계(`phase`)·토큰(`thinkingTokens`/`responseTokens`)·속도(`tokPerSec`)·재시도(`retryAttempt`)·캐시 배지(`badges`)·오류(`error`)만 `RequestStatusSnapshot`으로 정제해 전송합니다(메시지 원문·응답/사고 텍스트·키·헤더·요청 본문 제외). 종료 상태 항목은 코어 메모리에서 1.5초 유예 후 자동 삭제해 누적을 막습니다.
  - `core-host.cjs`는 `/api/core/status`와 SSE 초기 재전송 시 캐시된 과거 `serverNow`에 경과 시간을 더해 현재 전송 기준 시각으로 보정합니다. `coreClient.ts`는 `request-status` SSE 전용 시퀀스로 느린 `/api/core/status` 응답이 더 새 SSE 진행·종료·삭제 상태를 덮어쓰지 않게 보호하면서 일반 `jobs` 대조는 유지합니다. `showRequestStatus === false` 전환·작업 종료·단절·재동기화 시 원격 항목을 정리하며, `requestStatus.ts`의 기기 로컬 400ms tick·토크나이징·타이머 생존은 원격 항목을 제외합니다.
  - `notificationSound.ts`의 `playNotificationSound`와 `notifyGenerationComplete`(Termux `/api/termux-notify` 우선, 미지원 시 브라우저 `Notification`)는 `isCoreRuntime()`에서 실행되지 않습니다. `coreRunner.ts`는 `sendChat`의 `onGenerationComplete`가 호출되고 오류·중단 없이 끝난 비-트리거 생성에만 `generated: true`·`elapsedMs`·`character`를 붙이며, `core-host.cjs`는 이를 실시간 SSE `done` 방송에만 포함합니다. `coreClient.ts`는 `jobId`별 1회 중복 방지 후 `playMessage`/`notification` 설정에 따라 기기에서만 재생·표시합니다.
- **내장 자동 번역·감정/이미지 동기화·자동 TTS 분리 (P3):**
  - **서버 자동 번역:** `serverAutoTranslate.ts`가 `coreRunner.ts`의 본문 저장·확정 답변 표시 직후 살아 있는 신규 `char` 메시지만 골라 `ChatBody.svelte`와 동일한 3분기(`llm + translateBeforeHTMLFormatting`, `!legacyTranslation`의 `'pretranslate'`, `legacyTranslation`의 `'notrim'`)로 `translateHTML`을 실행합니다. `chatDisplay.svelte.ts`의 `lookup` 캐시를 재사용해 표시 훅을 중복 실행하지 않으며, 메시지 원문(`msg.data`)은 수정하지 않습니다. `translator.ts`는 LLM 캐시(`cache/llm-translate/`) 저장을 완료까지 대기하고, 비-LLM 번역도 영구 HTML 캐시(`cache/html-translate/`)에 저장해 클라이언트를 나중에 열거나 다른 기기로 접속해도 재사용합니다(`regenerate: true` 수동 재번역·기존 번역문 편집·`autoTranslateCachedOnly`·`translatorType === 'none'` 유지). `ChatBody.svelte`는 코어 작업 진행 중 임시 스트림/최신 답변의 클라이언트 자동 번역을 보류하고, 서버 번역 실패 메시지(`failedTranslationMessageIds`)는 자동 재시도하지 않되 수동 재번역 시 실패 표시를 해제합니다. 번역 완료음(`playMessageOnTranslateEnd`)은 코어에서 차단하고 실시간 `job: done`의 `translated: true`에서만 기기 재생합니다.
  - **감정(`CharEmotion`) 및 내장 이미지 생성(`viewScreen === 'imggen'`):** `coreEmotion.ts`가 방별(`chaId`/`chatId`) 감정 이력(최대 4건)을 격리 관리하며, `imggen` data URI는 채팅 인레이(`inlay/`)·캐릭터 에셋(`assets/`)과 분리된 영구 KV 접두사(`cache/viewscreen-imggen/`)에 저장하고 교체된 이전 `imggen` 자산은 참조가 없을 때 정리합니다. `util.ts`의 `getEmotion`이 `imggen` KV 자산 경로를 `getCharImage(raw, 'plain')`로 해석합니다. `core-host.cjs`는 허용 목록 검증 후 호스트 단조 증가 `seq`를 부여해 `save/__core_emotions.json`에 영구 저장하고 `/api/core/status`와 SSE 재접속에 재생합니다. `coreClient.ts`와 `globalApi.svelte.ts`(`changeChatTo`)는 현재 열린 캐릭터·방과 `viewScreen`이 일치하는 최신 `seq`만 `CharEmotion` 스토어에 반영해 다른 방·구형 결과 덮어쓰기를 막습니다.
  - **기기 전용 자동 TTS 분리:** `process/index.svelte.ts`는 `abortSignal.aborted` 시 자동 TTS·`imggen`을 건너뛰고 감정·이미지 후처리 오류를 격리해 확정 본문 저장을 보존합니다. `core-host.cjs`는 현재 연결된 SSE 기기 수를 `hello_ack.sseClients`와 실시간 `sse-clients` 메시지로 코어에 전파하며, 코어는 WS 단절·중지 시 수신자 수를 `0`으로 초기화합니다. `process/tts.ts`는 `isCoreRuntime()`에서 `setCoreTtsHandlers`의 수신자 가드(`canDispatch`)를 통해 연결된 기기가 없거나 핸들러가 비활성(`.po` 배치)이면 `ttsReadOnlyQuoted`·`BeforeTTS`·외부 유료 음성 API 합성을 아예 건너뜁니다. 기기가 연결된 일반 생성과 `/multisend` 배치에서만 기기 합성(`webspeech`, `vits`)은 텍스트·음성 메타데이터를 `device` 이벤트로, 외부 음성 API(`elevenlab`, `VOICEVOX`, `openai`, `novelai`, `huggingface`, `gptsovits`, `fishspeech`)는 서버 1회 합성 및 `AfterTTS` 후처리 후 `/api/core/tts-audio` 단기 클립을 통해 `audio` 이벤트로 전달합니다(코어에서 `speechSynthesis`/`AudioContext`/VITS 미호출). `core-host.cjs`는 연결된 기기가 없으면 오디오 저장도 건너뛰고 `tts` 이벤트를 재접속 시 재생하지 않습니다. `coreClient.ts`는 실시간 SSE `tts`만 `id` 중복 방지 후 현재 활성 채팅과 `ttsAutoSpeech`/`ttsMode` 설정을 확인해 기기에서 1회 재생합니다. 수동 재생과 비서버 동작은 그대로 유지합니다.

## 데이터 흐름

### 마지막으로 연 채팅

Node 모드의 `bootstrap.ts`는 화면을 열기 전에 `/api/read`로 `config/active-chat`을 읽습니다. `activeChat.ts`가 배열 순서가 아닌 `chaId`·`chatId`로 방을 찾습니다. 홈(`null`), 기록 없음, 삭제된 방, 휴지통 캐릭터는 홈으로 열며 기기의 오래된 캐릭터 기록을 대신 쓰지 않습니다. 스크롤 좌표나 읽던 메시지 ID는 기록하지 않습니다.

`globalApi.svelte.ts`는 최초 상태를 기준으로만 쓰고 이후 기기에서 바뀐 선택을 세션 잠금이 적용되는 `/api/write`에 순서대로 보냅니다. 종료 이벤트에 의존하지 않습니다. 쓰기 실패는 기기에 알리며 온라인 복귀 시 현재 선택으로 재시도합니다. 코어와 비활성화된 탭은 이 기록을 갱신하지 않습니다.

코어는 `active-chat`을 받으면 마지막 희망 방을 기억합니다. `coreRunner.ts`의 직렬 큐에서 생성·미리보기가 끝난 뒤 최신 ID를 다시 찾아 본문과 토글을 불러옵니다. 전환 직전 이전 방의 저장에 실패하면 메모리 본문을 버리지 않습니다. 휴대폰의 UI 연결 종료는 홈 이동이 아닙니다.

### 보내기

```
클라이언트: 보내기 → 변경분과 제출 초안 저장 → POST /api/core/send
서버: 작업 등록 → WS send → 코어
코어: 채팅 다시 읽기 → 입력 처리 → 사용자 메시지 저장 → input-saved
서버: 제출 ID가 일치하는 초안만 삭제 → 클라이언트에 접수 성공 응답
코어: sendChat(플러그인·트리거 포함) → 본문 저장 → 확정 답변 표시 → 변경 시 재저장
서버: chat-updated / job 종료를 SSE로 방송
클라이언트: 채팅을 서버에서 다시 받음 (화면을 껐다면 다음에 열 때 받음)
```

- 위 순서는 입력창에서 일반 텍스트를 보낼 때입니다. `waitForInput: true`로 요청하며, 클라이언트가 응답 전에 닫혀도 서버가 `submissionId`로 제출한 초안을 식별합니다. 입력 저장 전 실패하면 초안을 남깁니다. 재생성·이어쓰기나 이 옵션을 보내지 않는 플러그인 호출은 접수 즉시 작업 ID를 받습니다.
- 모델 작업 `core`와 `main`은 같은 채팅의 중복 생성 차단을 공유합니다. 브라우저의 일반 복구 목록에는 `main`만 포함하며 코어는 자동 재전송용 `pending_sends`를 만들지 않습니다. 후처리로 짧아진 결과를 브라우저가 모델 원문으로 덮어쓰지 않도록 하기 위해서입니다.

### 루트 DB 동기화 (설정·캐릭터·프리셋 등)

- 루트 DB를 저장하면 서버가 `db-patch {etagBefore, etag, patch}`를 다른 쪽(클라이언트 SSE, 코어 WS)에 방송합니다.
- 받는 쪽은 자기 etag가 `etagBefore`와 같으면 패치만 적용하고, 다르면 최신 DB를 받아 자기 미저장 변경을 얹습니다(rebase). 이 rebase는 원래 PocketRisu에 있던 기능입니다.
- 저장이 409(버전 충돌)를 받아도 같은 rebase로 해결합니다.
- 코어 WebSocket이 다시 붙으면 서버가 `db-etag`를 보내고, 코어는 놓친 변경이 있으면 rebase합니다.

### 채팅 본문

- 채팅은 루트 DB와 따로 저장합니다(`/api/chat-content`). 받을 때는 원래 있던 지문(fingerprint) 기반 차분 전송을 씁니다. 바뀐 뒤쪽 메시지만 받습니다.
- 최종 저장 중 채팅이 바뀌면 총 3회까지 저장합니다. 안정된 시점에 자동저장으로 넘기며, 최종 저장 실패나 계속되는 변경은 성공으로 보고하지 않습니다. 완료 이후에 따로 실행되는 플러그인 작업은 기존 자동저장 경로를 사용합니다.
- 저장 응답은 서버 메모리 반영을 뜻합니다. 디스크 기록은 기존 지연 저장 방식이므로 강제 종료 시 무손실을 보장하지 않습니다.

### V3 화면 핸들러 (`RISU_PLUGIN_SERVER_UI=1`)

`pluginUiClient.ts`와 `pluginUiCore.ts`가 `/api/plugin-ui/ws`와 코어 소켓을 통해 화면 변경과 입력을 전달합니다. 서버는 V3 본체를 실행하고 클라이언트는 화면만 표시합니다. Node에서 중계 설정을 확인하지 못하면 클라이언트는 V3를 실행하지 않습니다. V2의 기존 로드 방식은 유지합니다.

- `sendChat`은 출력 리스너 처리 후 생성 메시지 ID를 보고합니다. 코어는 작업별로 중복 ID를 합치고, 살아 있는 확정 답변에만 실제 인덱스로 `risuChatParser`와 `ParseMarkdown`을 적용합니다. 스트리밍 중간문, 실패한 재생성, 미리보기는 이 처리를 시작하지 않습니다. `saveFinalChat`은 표시 도중 생긴 채팅 변경만 다시 저장하며 표시 훅 자체를 반복하지 않습니다. 훅이 반환하지 않으면 본문은 먼저 저장돼도 작업 종료는 늦어질 수 있습니다.
- 기기의 `display-cache` 요청은 같은 답변이 처리 중이면 그 결과를 기다립니다. 방·메시지 ID, 인덱스, 본문, 스와이프, 파서 입력, 스크립트 변수·모듈·전역 변수 상태가 맞으면 `processScriptFull`의 출력 문자열만 돌려줍니다. 기기에서 에셋·Markdown 처리와 정제는 계속합니다. 불일치는 `null`이며 빈 문자열과 다릅니다. 최근 20건은 메모리에만 유지하므로 재시작·무효화 이후에는 기존 표시 경로가 다시 실행될 수 있습니다.
- 서버는 초기 표시 개수만큼 최근 행을 스크립트 없는 별도 iframe에 그립니다. 캐시가 없는 과거 행은 텍스트로 두며 열람만으로 과거 훅을 돌리지 않습니다. `phone-gone` 시 같은 `getRootDocument()` 복제 문서에 서버 채팅 영역을 붙이고, 다음 기기 화면 스냅샷 직전에 제거합니다. 기기 연결 중에는 기기 DOM이 우선입니다. 복제 문서 자체가 실제 기기의 레이아웃·픽셀을 재현하지는 않습니다.

- `getRootDocument()`의 `focus()`와 `scrollIntoView()`는 미전송 DOM 변경을 먼저 보낸 뒤 연결 세대와 요소 ID가 맞는 클라이언트에서 실행합니다. 메인 화면 키 조작은 등록된 이벤트와 서버가 만든 활성 요소로 제한하며, 편집 영역·IME 조합은 보내지 않습니다. 별도 iframe의 입력 경로는 다릅니다.
- 메뉴 클릭은 현재 채팅 정보가 먼저 도착하도록 하고, 채팅 로딩 후 메뉴 종류·ID·등록 번호를 확인합니다. 서버에서 받은 메뉴와 패널만 교체합니다. `pluginProviders.svelte.ts`는 실행 함수와 분리된 V3 모델 표시 정보를 로컬 목록과 합칩니다.
- 작업 중에는 작업 채팅, 그 외에는 클라이언트에서 지정한 캐릭터·채팅 ID를 사용합니다. `runLLMModel()`의 모델 바인딩과 캐시 키는 같은 호출 시점의 채팅을 사용합니다. 권한 확인 중 대상이 달라진 쓰기·전송은 거절합니다. 다른 채팅 작업과 충돌하는 메뉴는 안내 후 중단하고, 오래된 표시 요청에는 가공 전 데이터를 돌려줍니다. 외부 타이머가 나중에 독립적으로 호출하는 API까지 이전 메뉴에 묶지는 않습니다.
- 코어만 재연결되면 Node가 `resync`를 보내 클라이언트의 현재 화면을 다시 요청합니다. 메뉴·모델 목록과 코어에 남은 창을 다시 보내며, 이전 클릭이나 화면 명령을 재생하지 않습니다. DOM 중계는 shadow root 내용을 함께 옮기고, Canvas·WebGL은 바뀐 캔버스만 약 125ms마다 webp 그림으로 보냅니다. 기기 iframe은 스크립트가 없어 `<canvas>`가 비트맵을 그리지 않으므로 그림을 캔버스의 배경 이미지로 붙입니다. Web Audio는 전송하지 않습니다.
- 전용 창(`frameMirror.ts` · `pluginUiClient.ts` · `pluginUiCore.ts`)은 기기와 실행 iframe 모두 `allow-forms` 없이 동작합니다. 코어가 중계된 클릭·Enter를 실행할 때 플러그인의 취소, 비활성 버튼, 유효성 검사와 이미 처리된 제출을 확인합니다. 브라우저가 제출 이벤트를 생략하면 제출 버튼 정보를 담은 `SubmitEvent`를 한 번 전달합니다. Enter에서 뒤따르는 기본 클릭과 중복된 제출은 제외하고 기본 페이지 이동은 막습니다. 서버에서 값을 대입하면 브라우저의 길이 검사가 달라지므로 기기가 보낸 `tooShort`·`tooLong`은 해당 입력값과 현재 제약이 일치할 때만 반영합니다. 플러그인의 `requestSubmit()` 자체는 재정의하지 않습니다.
- 나머지 전용 창 조작은 `<label>` 내부 체크박스·라디오 단일 토글 및 키보드 `change`, 키보드 `repeat`/`isComposing`(한글 IME 보존), 포인터/터치 이동 동기 스냅샷 및 종료 이벤트 전 플러시, 창 닫기/연결 종료 시 타이머·이동 큐·파일 시트·대기 피커 정리, 다운로드 URL 스킴 제한(`data:`, `http:`, `https:`, `/`)을 공통 처리합니다. `displayViaCore`가 타임아웃·단절로 원문 폴백된 경우 소켓 재연결(`open`/`resync`) 시 저장 본문을 수정하지 않고 `ReloadGUIPointer`로 표시만 다시 요청합니다.

### 플러그인 저장소

- 플러그인 값은 서버 kv(`plugin-storage/*`)에 있습니다. 클라이언트가 쓰거나 지우면 서버가 `plugin-storage` 이벤트를 방송하고, 코어는 해당 키의 캐시를 무효화합니다. V3 전용 코어는 현재 로드 이후 한 번도 읽지 않은 키의 변경만으로는 재시작하지 않습니다. 없는 값을 조회한 경우도 읽기로 기록합니다. 사용한 키·키 열거·전체 스냅샷·V2·추적 정보가 없는 경우에는 기존 전체 갱신을 유지합니다.
- V3 `pluginStorage.setItem()` 실패 시 `false`를 반환하고 연결된 화면에 플러그인 이름과 함께 알립니다. `setArgument()`로 추가한 선언 외 키는 같은 이름의 플러그인을 갱신할 때 보존합니다. 삭제된 선언, 신규 선언, 명시적으로 제공한 교체 값은 구분합니다.

### 권한 중계

- 코어의 플러그인이 권한을 물으면 코어 → 서버 → 클라이언트(SSE)로 확인 창을 띄웁니다.
- 클라이언트의 답은 공유 권한 상태에 기록되고, 코어가 그걸 읽어 진행합니다. 클라이언트가 없으면 60초 뒤 그 요청만 실패합니다.

### 여러 기기: 나중에 연 기기 우선

- `session-lock.cjs`의 `takeOverOnBoot`: 페이지가 열리면 저장 권한을 가져가고, 이전 페이지는 비활성이 됩니다.
- 이전 기기에는 원래 PocketRisu의 "현재 탭이 비활성화되었습니다" 창이 뜹니다. 그 화면으로 돌아오거나 다음 저장이 423을 받을 때입니다.
- 코어는 세션 락 밖에 있습니다. 루트 DB 저장은 etag로 순서를 맞춥니다.

### 휴면 복귀

- 화면이 5분 넘게 숨겨졌다가 돌아오면 새로고침 없이 그 자리에서 서버 값으로 맞춥니다(`resyncAfterDormancy`). 입력창 글과 보던 채팅은 그대로입니다.
  - 루트 DB: 미저장분이 없으면 HEAD + `If-None-Match`로 서버 버전만 묻습니다. 같으면(304) 받지 않습니다. 다르거나 실패한 저장이 있었으면, 미저장분을 버리고 서버 값으로 rebase합니다.
  - 플러그인 값: 한 번의 bulk 요청으로 다시 받습니다(`reloadFromServer`). 바뀐 값이 있을 때만 플러그인을 다시 로드합니다.
- 채팅 본문은 5분 기준과 별개입니다. 화면 복귀·SSE 재연결·30초 주기 상태 조회에서 `/api/core/status`의 `chatChanges`(최근 20개 채팅의 코어 변경 버전)를 비교해 놓친 변경이 있는 열린 채팅을 다시 받습니다. 첫 조회는 비교 기준입니다.
- 브라우저는 관찰한 미완료 작업과 아직 알리지 못한 오류의 ID만 남깁니다. 최근 기록에 없는 작업은 성공으로 추정하지 않고 완료 여부를 확인할 수 없다고 알립니다. 일반 작업·변경 기록은 서버 메모리에만 있으며 프로세스 재시작 뒤 파이프라인을 재개하는 기능은 아닙니다.

### 자동 제안 (P4)

- `src/ts/process/autoSuggest.ts`가 프롬프트 조립(`buildAutoSuggestPrompt`), 로컬 서브모델 판별(`isLocalAutoSuggestModel`), 결과 파싱(`parseAutoSuggestResult`), 요청 실행(`requestAutoSuggestions`)을 클라이언트·코어가 공유합니다.
- 서버 모드에서 `coreRunner.ts`는 일반 `send`·`reroll`·`continue`의 확정 답변 본문을 먼저 저장합니다. `useAutoSuggestions`가 켜져 있고 방의 마지막 실제 메시지가 이번에 확정된 캐릭터 답변일 때만 제안을 생성해 `chat.suggestMessages`에 저장합니다. `/multisend`는 마지막 항목의 출력 ID만 대조하므로 앞 항목이 성공해도 마지막 항목이 실패하면 자동 제안 모델을 호출하지 않습니다.
- 새 전송·재생성·이어쓰기 시작 시 이전 제안(`suggestMessages`)을 비우고(재생성 실패 시 원래 제안 복원), 제안 생성 중 채팅 끝 메시지가 바뀌면 오래된 결과를 버립니다. 제안 실패는 `suggestError`로만 격리해 답변 본문을 보존합니다.
- `Suggestion.svelte`는 서버 모드에서 마운트·재연결·방 이동 시 자동 모델 호출을 하지 않고 서버에 저장된 `chat.suggestMessages`만 표시합니다. 수동 리롤 버튼만 `POST /api/core/send { mode: 'suggest' }`로 서버에 위임합니다.

### 서버 배치 (`.po` 번역 · `/multisend`) (P4)

- 서버 모드에서 `postChatFile`(`.po`)과 `/multisend`(`clear|||` 포함, `processMultiCommand`에서 `|||`를 STScript 단일 `|` 파이프로 잘못 자르지 않도록 보정)는 기기 `for` 루프를 돌지 않고 전체 배치를 `POST /api/core/batch`로 1회 접수합니다. `/multisend` 접수 실패 시 `processMultiCommand`는 `null`을 반환해 `DefaultChatScreen.svelte`가 기존 초안이나 대기 중 새로 편집한 입력을 보존하고 일반 메시지로 전송하지 않으며, 접수 성공 시에도 방·입력·번역 초안이 이미 바뀌었다면 늦은 응답이 현재 초안을 지우지 않습니다.
- `core-host.cjs`는 채팅당 기존 활성 작업 잠금(`409`)을 공유해 중복 실행을 막고, 원문 입력·번역문을 SSE나 `/api/core/status`·`__core_batches.json`에 싣지 않고 진행 카운트·단계(`input`/`generate`/`postprocess`/`save`)·실패 요약·파일 메타데이터만 유지합니다.
- `coreRunner.ts`의 `executeBatchJob`은 시작 채팅(`chaId`/`chatId`)에 고정해 순차 실행하며, 서버·비서버(`.po` `sendPofile`) 양쪽 모두 `.po` 실행 시 기존 방 기록과 앞선 항목에 프롬프트·답변을 차례로 덧붙입니다(전체 기록 초기화는 명시적 `/multisend clear|||` 전용). `.po` 배치는 스트림 SSE·자동 TTS·자동 제안을 생략하고, `/multisend`는 연결된 SSE 기기가 있을 때만 자동 TTS를 허용하며 완료 시점에 자동 제안을 최대 1회만 수행합니다.
- 서버 배치에도 P0 저장 원칙을 적용합니다. 각 항목의 사용자 입력을 `saveTargetChat`으로 먼저 저장해 실패하면 모델 호출 없이 이전 기록을 복원·중단하고, 모델 출력이 확정되면 표시·감정·자동 번역 후처리 전에 `saveFinalChat`으로 먼저 저장하며 후처리 중 채팅이 변경되면 자동 재저장합니다. 저장 실패를 무시하거나 `current.saved = true`로 잘못 처리하지 않으며, 선택적 후처리·TTS·부분 `.po` 산출물 업로드·배치 마지막 자동 제안의 실패와 저장 실패도 `failures`/`fatalError`로 표면화합니다.
- `src/ts/process/files/poFile.ts`는 `.po`의 헤더·주석(`#. Note =`/`Notes =`, `#. Speaker =`)·`msgctxt`·줄바꿈(`\r\n`/`\n`)·마지막 빈줄 유무·따옴표/이스케이프·여러줄·100줄 초과 파일을 원형 보존 방식으로 파싱·재조립하며, 복수형(`msgid_plural`/`msgstr[n]`)이나 깨진 구문·NUL 바이트 등 미지원 형식은 손상시키지 않고 명시적으로 거부합니다.
- `.po` 결과는 각 항목 성공 시마다 `POST /api/core/batch-artifact`로 서버 디스크(`save/__core_batch_artifacts/`)에 원자적으로 갱신 저장되며, 연결된 SSE 기기가 없거나 브라우저를 닫아도 유지되어 다른 기기나 새로고침 뒤 `CoreBatchBanner.svelte`에서 `GET /api/core/batch-artifacts/:artifactId`로 전체/부분 결과를 다운로드할 수 있습니다. 결과 파일이 있는 배치를 정리할 때는 삭제 의미를 명시한 한/영 버튼(`결과 삭제` / `Delete result`)과 `alertConfirm` 확인창을 거치며, 취소 시 서버 디스크 결과 파일을 보존합니다.
- 배치 상태 요약은 `save/__core_batches.json`에 저장되며, 기동 시 `loadPersistedBatches`에서 메타데이터 파일 읽기·파싱이 실패하거나 형식이 깨져도 `.tmp` 임시 파일만 정리하고 디스크의 정상 `.po` 산출물은 일괄 삭제하지 않습니다. 서버·코어 재시작 또는 단절 시 미완료 배치는 `error`로 마감하고 절대 자동 재실행(자동 과금)하지 않습니다.

## 바뀐 파일

### 새 파일

| 파일 | 역할 |
|---|---|
| `core.html`, `src/core.ts` | 코어 진입점 |
| `src/ts/core/coreRunner.ts` | 코어 명령 처리·대기열·감시·플러그인 재로드 |
| `src/ts/core/serverAutoTranslate.ts` | 확정 답변 기준 서버 내장 자동 번역·표시 캐시 재사용 |
| `src/ts/core/coreEmotion.ts` | 방별 `CharEmotion`·`imggen`(`cache/viewscreen-imggen/`) 영구 저장 및 허용 목록 발행 |
| `src/ts/process/autoSuggest.ts` | 서버·클라이언트 공용 자동 제안 프롬프트·파싱·오래된 제안 방지 |
| `src/ts/process/files/poFile.ts` | 원형 보존 `.po` 파서·재조립기 및 미지원 형식 명시 거부 |
| `src/lib/ChatScreens/CoreBatchBanner.svelte` | `.po`·`/multisend` 서버 배치 진행·실패·중지·다운로드·닫기 UI |
| `src/ts/core/finalSave.svelte.ts` | 최종 저장 중 채팅 변경·교체 감지 |
| `src/ts/core/coreClient.ts` | 브라우저 쪽 코어 연결(명령, SSE, 상태) |
| `src/ts/core/coreEnv.ts`, `coreFlag.ts` | 코어 실행 환경 보정, 코어 판별 |
| `server/node/core-host.cjs` | 코어 인증·WS·SSE·명령 API·권한 중계·배치/산출물 저장 |
| `server/node/core-launcher.cjs` | 코어 Chromium 실행·감시·재시작 |

### 주요 수정

| 파일 | 내용 |
|---|---|
| `src/ts/globalApi.svelte.ts` | 원격 DB 이벤트 적용, 휴면 복귀 재동기화, 저장 경로 |
| `src/ts/storage/risuSave.ts` | 원격 패치 적용, 기기별 화면 카운터(`reloadKeys`) 패치 제외 |
| `src/ts/storage/nodeStorage.ts`, `autoStorage.ts` | 코어 모드(키·읽기 전용 경로), DB 버전 확인 |
| `src/ts/storage/chatStorage.ts` | 서버에서 채팅 다시 받기(`reloadChatFromServer`) |
| `src/ts/plugins/pluginStorageStore.ts` | 원격 변경 무효화, 서버에서 전부 다시 받기 |
| `src/ts/plugins/apiV3/pluginPermissionCache.ts`, `v3.svelte.ts` | 코어의 권한 대기·중계 |
| `src/ts/status/requestStatus.ts` | 진행 상태 허용 목록 스냅샷 정제, 원격 미러링·정리 |
| `src/ts/notificationSound.ts`, `src/ts/process/index.svelte.ts` | 코어 측 완료음·알림 차단, `onGenerationComplete`, 취소 시 자동 TTS/`imggen` 차단 및 후처리 오류 격리 |
| `src/ts/translator/translator.ts`, `src/lib/ChatScreens/ChatBody.svelte` | LLM 저장 대기·비-LLM 영구 HTML 번역 캐시(`cache/html-translate/`), 코어 작업 중 자동 번역 경합·실패 재시도 방지 |
| `src/ts/util.ts`, `src/ts/process/tts.ts` | `getEmotion`의 `imggen` KV 자산 해석, 코어/기기 TTS 경로 분리(`device`/`audio`) 및 오류 보고 |
| `src/ts/core/pluginUiClient.ts`, `pluginUiCore.ts`, `src/ts/plugins/apiV3/frameMirror.ts` | 전용 창 폼·체크박스·키보드·터치·다운로드·정리 보완 및 `editDisplay` 재연결 복구 |
| `src/lib/ChatScreens/Suggestion.svelte` | 공용 자동 제안 호출, 서버 모드 자동 과금 차단, 수동 리롤 서버 위임 및 번역 레이스 방지 |
| `src/ts/process/command.ts`, `src/ts/process/files/multisend.ts` | `/multisend`(`clear|||`) 및 `.po` 서버 배치 위임, 안전한 `.po` 검증·로컬 폴백 유지 |
| `src/lib/ChatScreens/DefaultChatScreen.svelte` | 보내기·정지·재생성을 코어로, `CoreBatchBanner` 표시 |
| `src/lang/en.ts`, `src/lang/ko.ts` | P4 자동 제안·`.po` 오류·배치 상태 한/영 문구 |
| `server/node/server.cjs` | 변경 방송, `/core.html`, 코어 실행 연결 |
| `server/node/session-lock.cjs` | 나중에 연 기기 우선(`takeOverOnBoot`) |
| `Dockerfile` | Chromium·tini 설치, node 직접 실행 |
