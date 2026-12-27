<p align="center">
  <a href="../en/migration.md">English</a> | <strong>한국어</strong>
</p>

# 데이터 이전 가이드

RisuAI나 기존 PocketRisu에서 PocketRisu 서버 모드로 데이터를 옮기는 방법입니다.

- **RisuAI에서 이전**
  - [1. RisuAI 계정에서 가져오기](#1-risuai-계정에서-가져오기) — 웹 리스 계정 연동. 서버가 계정 데이터를 직접 받음.
  - [2. 로컬 백업 파일(.bin) 이전](#2-로컬-백업-파일bin-이전) — 가장 일반적인 방법.
- **PocketRisu에서 이전**
  - [3. PocketRisu 데이터 그대로 쓰기](#3-pocketrisu-데이터-그대로-쓰기) — 현재 버전 PocketRisu.
  - [4. Save 폴더 zip 업로드](#4-save-폴더-zip-업로드) — 구버전 PocketRisu(노드리스), 소규모 데이터.
  - [5. Save 폴더 직접 복사](#5-save-폴더-직접-복사) — 구버전 PocketRisu(노드리스), 대규모 데이터.

> ⚠️ 1, 2, 4, 5번은 서버 모드의 **현재 데이터를 가져온 데이터로 덮어씁니다** (병합되지 않습니다). 이전하기 전에 기존 데이터를 백업해 두세요.


---

## RisuAI에서 이전

### 1. RisuAI 계정에서 가져오기

서버가 웹 리스(risuai.xyz) 계정에 저장된 캐릭터, 채팅, 설정, 이미지를 직접 받아 옵니다.

1. **웹 리스** (계정 연동을 사용하지 않고 있었다면): 설정 > 계정 & 파일에서 로그인한 뒤 "계정에 데이터 저장"을 켭니다. 선택 창이 뜨면 "계정에 데이터 현재 덮어쓰기"를 고르고, 확인 입력란에 `RISUAI`를 입력합니다.
2. **서버 모드**: 설정 > 데이터 이전 > "RisuAI 계정에서 가져오기"에서 RisuAI 이용약관에 동의하고 로그인합니다.
3. 가져올 캐릭터, 채팅, 이미지 수와 예상 소요 시간을 확인한 뒤 "가져오기 시작"을 누릅니다.
4. 완료되면 자동으로 새로고침됩니다.

- 1초에 하나씩 받아 오므로 이미지가 많으면 몇 시간이 걸릴 수 있습니다.
- 도중에 서버가 재시작되거나 RisuAI 로그인이 만료되더라도, 다시 로그인하면 남은 항목만 이어서 받습니다.
- 채팅에 삽입된 이미지(인레이)는 가져오지 않습니다.

### 2. 로컬 백업 파일(.bin) 이전

1. **기존 RisuAI**: 설정 > 백업 > "로컬 백업 저장"으로 `.bin` 파일을 내보냅니다.
2. **서버 모드**: 설정 > 데이터 이전 > "원본 리스 로컬 백업 불러오기"로 `.bin` 파일을 가져옵니다.

> ⚠️ 최신 웹 리스(risuai.xyz)에서 만든 백업은 암호화되어 있어 "암호화된 백업" 안내와 함께 불러오기가 거부됩니다([kwaroran/Risuai#1681](https://github.com/kwaroran/Risuai/issues/1681)). 이 경우 [1. RisuAI 계정에서 가져오기](#1-risuai-계정에서-가져오기)를 사용하세요.


---

## PocketRisu에서 이전

### 3. PocketRisu 데이터 그대로 쓰기

저장 형식이 동일하므로 PocketRisu의 `save` 폴더나 Docker 볼륨을 그대로 사용할 수 있습니다.

- **포터블 / Git Clone**: 기존 설치 폴더의 `save` 폴더를 서버 모드 설치 폴더에 복사합니다.
- **Docker**: 기존 `docker-compose.yml`이 있는 폴더에서 파일을 이 저장소의 `docker-compose.yml`로 교체한 뒤 실행합니다. 볼륨 이름이 같아 기존 데이터가 그대로 유지됩니다.
  ```bash
  docker compose down
  curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
  docker compose up -d
  docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
  ```

### 4. Save 폴더 zip 업로드

1. 구버전 PocketRisu의 `save` 폴더를 zip으로 압축합니다.
2. 서버 모드의 설정 > 데이터 이전 > "노드리스에서 save 폴더 가져오기"를 엽니다.
3. "Save 폴더에서 불러오기 (Zip 업로드)"로 zip 파일을 업로드합니다.

> 파일 용량이 크면 업로드에 실패할 수 있습니다. 이 경우 [5. Save 폴더 직접 복사](#5-save-폴더-직접-복사)를 사용하세요.

### 5. Save 폴더 직접 복사

대용량 데이터(수 GB 이상)를 이전할 때 적합한 방법입니다.

1. 서버를 중지합니다.
2. 구버전 PocketRisu의 `save` 폴더 내용을 서버 모드의 `save` 폴더에 복사합니다.
    - **포터블 / Git Clone**: 설치 폴더의 `save` 폴더
    - **Docker**:
      ```bash
      docker compose stop
      docker cp ./save/. risuai-nodeonly:/app/save/
      docker compose start
      ```
3. 서버를 시작하면 자동으로 마이그레이션됩니다. 진행률은 서버 로그(터미널, Docker는 `docker compose logs`)에서 확인할 수 있습니다.
4. 마이그레이션이 완료되면 설정 > 데이터 이전 > "노드리스에서 save 폴더 가져오기" > "마이그레이션된 Save 파일 정리"를 실행해 원본 파일을 지우고 디스크 공간을 확보합니다.


---

## 어떤 방법을 선택해야 하나요?

| 상황                                        | 권장 방법                   |
| ------------------------------------------- | --------------------------- |
| 웹 리스에서 이전                            | 2. `.bin` 백업              |
| 웹 리스에서 이전, 백업이 암호화되어 거부됨  | 1. RisuAI 계정에서 가져오기 |
| PocketRisu에서 이전                         | 3. 데이터 그대로 쓰기       |
| 구버전 PocketRisu에서 이전, 데이터 소규모   | 4. zip 업로드               |
| 구버전 PocketRisu에서 이전, 데이터 대규모   | 5. Save 폴더 직접 복사      |


---

## 가져오기 용량 한도

스트리밍 `.bin` 백업 가져오기와 Save 폴더 ZIP 업로드는 서로 다른 환경 변수를 사용합니다(바이트 단위, 양의 안전 정수):

| 변수 | 기본값 | 적용 대상 |
| --- | --- | --- |
| `RISU_BACKUP_STREAM_MAX_BYTES` | `4294967296` (4 GiB) | 스트리밍 `.bin` 백업 가져오기 (`/api/backup/import`, `/api/backup/import/prepare`) |
| `RISU_BACKUP_IMPORT_MAX_BYTES` | `536870912` (512 MiB) | Save 폴더 ZIP 업로드 및 압축 해제 크기 (`/api/migrate/save-folder/upload`) |

이전에 `.bin` 백업 크기 한도를 조정하기 위해 `RISU_BACKUP_IMPORT_MAX_BYTES`를 설정했다면 해당 값을 `RISU_BACKUP_STREAM_MAX_BYTES`로 옮긴 뒤 서버를 재시작하세요. 잘못된 값이나 0 이하, 정수가 아닌 값은 기본 한도로 대체됩니다.


---

← [README로 돌아가기](../../i18n/README.ko.md)
