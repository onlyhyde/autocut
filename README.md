# AutoCut

AI-powered short-form video content creation and publishing agent.

Trending topics and product information are collected, transformed into polished video scripts, rendered via Google Veo 2, and automatically published to TikTok, YouTube Shorts, and Instagram Reels — with full i18n support for multilingual subtitles and narration.

## Architecture

```
Trend Collector → Script Generator → Video Producer → Upload Manager
                        ↑                  ↑
                   Gemini 2.5 Pro     Vertex AI Veo 2
                                          ↓
                                   FFmpeg Post-Processing
                                   (subtitles, TTS, format)
                                          ↓
                                   Quality Gate → Platform Upload
```

**Core Stack**: Node.js 22 · TypeScript · Fastify 5 · BullMQ · PostgreSQL 16 · Redis 7 · Drizzle ORM

## Prerequisites

- **Node.js** >= 22.0.0
- **Docker** & Docker Compose (for PostgreSQL, Redis)
- **FFmpeg** (for video post-processing)
- **Google Cloud** account with billing enabled
- **Platform developer accounts** (YouTube, TikTok, Instagram)

## Getting Started

### 1. Clone & Install

```bash
git clone https://github.com/onlyhyde/autocut.git
cd autocut
npm install
```

### 2. Start Infrastructure

PostgreSQL 16과 Redis 7을 Docker로 실행합니다.

```bash
npm run docker:dev
```

실행 확인:

```bash
docker ps  # postgres, redis 컨테이너 확인
```

### 3. Environment Configuration

```bash
cp .env.example .env.local
```

`.env.local` 파일을 열고 아래 항목을 설정합니다.

#### 필수 설정

| 변수 | 설명 | 예시 |
|------|------|------|
| `DATABASE_URL` | PostgreSQL 연결 문자열 | `postgresql://autocut:autocut_secret@localhost:5432/autocut` |
| `REDIS_URL` | Redis 연결 문자열 | `redis://localhost:6379` |
| `GCP_PROJECT_ID` | Google Cloud 프로젝트 ID | `my-autocut-project` |
| `GOOGLE_APPLICATION_CREDENTIALS` | GCP 서비스 계정 키 경로 | `./service-account.json` |
| `GEMINI_API_KEY` | Gemini API 키 | [Google AI Studio](https://aistudio.google.com/apikey)에서 발급 |
| `TOKEN_ENCRYPTION_KEY` | OAuth 토큰 암호화 키 (64자 hex) | 아래 생성 명령 참조 |

#### Token Encryption Key 생성

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

출력된 64자 hex 문자열을 `TOKEN_ENCRYPTION_KEY`에 설정합니다.

### 4. JWT Key Pair 생성

API 인증에 사용되는 RS256 키 쌍을 생성합니다.

```bash
mkdir -p keys
openssl genrsa -out keys/jwt-private.pem 2048
openssl rsa -in keys/jwt-private.pem -pubout -out keys/jwt-public.pem
```

### 5. Database Migration

```bash
npm run db:generate   # SQL 마이그레이션 파일 생성
npm run db:migrate    # 마이그레이션 실행
```

DB 스키마를 브라우저에서 확인하려면:

```bash
npm run db:studio     # Drizzle Studio (http://localhost:4983)
```

### 6. Run the Application

```bash
# API 서버 (개발 모드, hot-reload)
npm run dev

# Worker 프로세스 (별도 터미널)
npm run start:worker
```

서버가 정상 실행되면:

```bash
curl http://localhost:3000/health
# → {"status":"ok","version":"0.1.0","uptime":...}

curl http://localhost:3000/health/ready
# → {"status":"ready","checks":{"database":"ok","redis":"ok"}}
```

## Google Cloud Setup

### Vertex AI (Veo 2 영상 생성)

1. [Google Cloud Console](https://console.cloud.google.com)에서 Vertex AI API를 활성화합니다.
2. 서비스 계정을 생성하고 `Vertex AI User` 역할을 부여합니다.
3. 키 파일(JSON)을 다운로드하여 프로젝트 루트에 `service-account.json`으로 저장합니다.

```bash
# API 활성화
gcloud services enable aiplatform.googleapis.com

# 서비스 계정 생성
gcloud iam service-accounts create autocut-sa --display-name="AutoCut Service Account"

# 역할 부여
gcloud projects add-iam-policy-binding $GCP_PROJECT_ID \
  --member="serviceAccount:autocut-sa@$GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/aiplatform.user"

# 키 파일 다운로드
gcloud iam service-accounts keys create service-account.json \
  --iam-account=autocut-sa@$GCP_PROJECT_ID.iam.gserviceaccount.com
```

### Cloud Storage (영상/오디오 저장)

```bash
gcloud services enable storage.googleapis.com
gsutil mb -l $GCP_REGION gs://$GCS_BUCKET_NAME
```

서비스 계정에 Storage Object Admin 역할을 추가합니다:

```bash
gcloud projects add-iam-policy-binding $GCP_PROJECT_ID \
  --member="serviceAccount:autocut-sa@$GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/storage.objectAdmin"
```

### Cloud TTS & Translation

```bash
gcloud services enable texttospeech.googleapis.com
gcloud services enable translate.googleapis.com
```

별도 역할 부여 없이 서비스 계정의 기본 권한으로 사용 가능합니다.

## Platform OAuth Setup

각 플랫폼에서 개발자 앱을 등록하고, Client ID/Secret을 `.env.local`에 설정합니다.

### YouTube

1. [Google Cloud Console > API & Services > Credentials](https://console.cloud.google.com/apis/credentials)
2. **OAuth 2.0 Client ID** 생성 (Web application 유형)
3. Redirect URI: `http://localhost:3000/api/v1/platforms/youtube/callback`
4. YouTube Data API v3 활성화
5. `.env.local`에 `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` 설정

> YouTube API 기본 쿼터는 하루 10,000 units이며, 영상 업로드 1회당 1,600 units을 소비합니다 (약 6회/일). 더 많은 업로드가 필요하면 [쿼터 증가를 신청](https://support.google.com/youtube/contact/yt_api_form)하세요.

### TikTok

1. [TikTok for Developers](https://developers.tiktok.com/) 에서 앱 등록
2. **Content Posting API** 권한 신청 (심사 소요: 수 주)
3. Redirect URI: `http://localhost:3000/api/v1/platforms/tiktok/callback`
4. `.env.local`에 `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` 설정

> TikTok 앱 승인은 시간이 걸리므로 개발 초기에 신청하는 것을 권장합니다.

### Instagram

1. [Meta for Developers](https://developers.facebook.com/) 에서 앱 생성
2. **Instagram Graph API** 추가, `instagram_content_publish` 권한 신청
3. Instagram Business 또는 Creator 계정을 Facebook Page에 연결
4. Redirect URI: `http://localhost:3000/api/v1/platforms/instagram/callback`
5. `.env.local`에 `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` 설정

> Instagram API는 Business/Creator 계정만 지원합니다. 개인 계정으로는 업로드할 수 없습니다.

## Operation Modes

| Mode | 설명 | `APP_MODE` |
|------|------|------------|
| **auto** | 트렌드 수집부터 업로드까지 완전 자동 | `auto` |
| **semi-auto** | 스크립트/영상 단계에서 사람 검토 후 승인 | `semi-auto` |
| **manual** | 관리자가 직접 스크립트를 입력하여 영상 생성 | `manual` |

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | 개발 서버 (hot-reload) |
| `npm run build` | TypeScript 빌드 |
| `npm start` | 프로덕션 API 서버 |
| `npm run start:worker` | BullMQ Worker 프로세스 |
| `npm run docker:dev` | 개발용 인프라 (PostgreSQL + Redis) |
| `npm run docker:down` | 인프라 중지 |
| `npm run db:generate` | DB 마이그레이션 생성 |
| `npm run db:migrate` | DB 마이그레이션 실행 |
| `npm run db:studio` | Drizzle Studio 실행 |
| `npm test` | 테스트 실행 |
| `npm run test:coverage` | 커버리지 포함 테스트 |
| `npm run lint` | ESLint 실행 |
| `npm run typecheck` | TypeScript 타입 검사 |

## Project Structure

```
src/
├── config/          # Zod-validated environment configuration
├── core/            # Orchestrator, pipeline, state machine
├── modules/
│   ├── auth/        # JWT (RS256), RBAC, OAuth token vault
│   ├── content/     # Content repository (Drizzle ORM)
│   ├── i18n/        # Translation, TTS, subtitle generation
│   ├── script/      # Gemini 2.5 Pro script generation
│   ├── trend/       # Trend collection (Google Trends, etc.)
│   ├── upload/      # YouTube, TikTok, Instagram adapters
│   └── video/       # Veo 2 adapter, FFmpeg, quality gate
├── api/             # Fastify routes, validators, middleware
├── workers/         # BullMQ workers (trend, script, video, upload, translate)
└── shared/          # Logger, errors, crypto, types
```

## Production Deployment

```bash
# Docker 이미지 빌드
docker build -f docker/Dockerfile -t autocut:latest .

# Docker Compose로 전체 스택 실행
docker compose -f docker/docker-compose.yml up -d
```

CI/CD는 GitHub Actions로 자동화되어 있습니다:
- **ci.yml**: PR/push 시 lint, typecheck, test, build
- **deploy.yml**: main push 시 GHCR에 이미지 게시

## Security

- **JWT RS256** 비대칭 키 인증 (access: 15min, refresh: 7day)
- **RBAC** 역할 기반 접근 제어 (admin, editor, viewer)
- **AES-256-GCM** 플랫폼 OAuth 토큰 암호화 저장
- **Helmet** HTTP 보안 헤더
- **Rate Limiting** API 요청 제한 (auth: 10/min, general: 100/min)
- **Audit Logging** 모든 민감 작업 기록

## License

Private - All rights reserved.
