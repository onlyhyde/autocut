# AutoCut Gap Analysis & Fix Plan

> **작성일**: 2026-04-04
> **목적**: QA 감사 결과 발견된 모든 갭을 체계적으로 정리하고, TDD 기반 수정 계획 수립

---

## 1. Gap Summary

| ID | 심각도 | 카테고리 | 갭 요약 | 파일 |
|----|--------|---------|---------|------|
| C1 | CRITICAL | Integration | Workers가 서비스 모듈을 호출하지 않음 (stub) | `src/workers/*.ts` |
| C2 | CRITICAL | Testing | 테스트 0개, vitest.config.ts/eslint 미존재 | `tests/`, root |
| C3 | CRITICAL | Types | VideoScript 타입 불일치 (drizzle vs shared) | `drizzle/schema.ts`, `shared/types/content.types.ts` |
| C4 | CRITICAL | Performance | Redis 연결 누수 (요청마다 새 연결) | `src/api/routes/auth.routes.ts` 외 3개 |
| C5 | CRITICAL | Build | dist/ 경로 오류 (rootDir 변경 반영 안됨) | `package.json`, `Dockerfile`, `docker-compose.yml` |
| C6 | CRITICAL | Build | Dockerfile에서 drizzle/ 디렉토리 미복사 | `docker/Dockerfile` |
| C7 | CRITICAL | Integration | Orchestrator 큐 이름 ≠ Worker 큐 이름 | `src/core/orchestrator.ts`, `src/workers/queue.registry.ts` |
| C8 | CRITICAL | Config | OAuth redirect URI 기본값이 실제 라우트와 불일치 | `src/config/app.config.ts`, `.env.example` |
| I1 | IMPORTANT | Security | Content integrity SHA-256 미사용 | `src/shared/crypto.ts` |
| I2 | IMPORTANT | Config | AppConfig가 Plan 대비 ~35%만 설정 가능 | `src/config/app.config.ts` |
| I3 | IMPORTANT | Feature | Trend 소스 1/3만 구현 (google-trends만) | `src/modules/trend/sources/` |
| I4 | IMPORTANT | Bug | orchestrator.ts에서 qualityScore를 retryCount로 오용 | `src/core/orchestrator.ts:245` |
| I5 | IMPORTANT | Feature | MFA — DB 컬럼만 있고 로직 없음 | `src/modules/auth/` |
| I6 | IMPORTANT | Feature | Prometheus 모니터링 미구현 | - |
| I7 | IMPORTANT | Bug | translate.worker에서 플랫폼이 youtube로 하드코딩 | `src/workers/translate.worker.ts:234` |
| I8 | IMPORTANT | Bug | ffmpeg.processor.ts convertFormat 이중 호출 | `src/modules/video/ffmpeg.processor.ts:291` |
| I9 | IMPORTANT | Feature | Dead Letter Queue 미구현 | `src/workers/` |
| I10 | IMPORTANT | Feature | 사용자 등록 엔드포인트 없음 | `src/api/routes/auth.routes.ts` |
| I11 | IMPORTANT | Dependency | pino-pretty 미설치 (dev 실행 시 crash) | `package.json` |
| I12 | IMPORTANT | Dependency | @fastify/jwt 미사용 (dead dependency) | `package.json` |
| I13 | IMPORTANT | Config | corsConfig/rateLimitConfig 정의 후 미사용 | `src/config/security.config.ts`, `src/api/middlewares/security.middleware.ts` |
| I14 | IMPORTANT | Auth | /health/ready가 인증 필요 (PUBLIC_PATHS 누락) | `src/api/middlewares/auth.middleware.ts:34` |
| I15 | IMPORTANT | Integration | POST /contents가 orchestrator를 호출하지 않음 | `src/api/routes/content.routes.ts:136` |
| I16 | IMPORTANT | Types | Worker간 VideoScript 타입 불일치 (DB vs Job) | `src/workers/script.worker.ts` |
| I17 | IMPORTANT | Schema | platform_tokens에 userId 컬럼 없음 (타입과 불일치) | `drizzle/schema.ts` |

---

## 2. Fix Priority & Execution Plan

### Wave A: Foundation Fixes (빌드/실행 불가 해��)

> **목표**: `npm run dev`와 `npm run build && npm start`가 최소한 실행되도록 수정

| 순서 | Fix | 갭 ID | TDD 검증 |
|------|-----|-------|---------|
| A1 | dist/ 경로 수정 (package.json, Dockerfile, docker-compose) | C5 | `npm run build && node dist/src/main.js` 실행 확인 |
| A2 | Dockerfile에 drizzle/ COPY 추가 | C6 | `docker build` 성공 확인 |
| A3 | pino-pretty devDependency 추가 | I11 | `npm run dev` 실행 확인 |
| A4 | @fastify/jwt 제거 (미사용) | I12 | typecheck 통과 확인 |
| A5 | vitest.config.ts + eslint.config.js 생성 | C2 일부 | `npm test` / `npm run lint` 실행 확인 |

### Wave B: Type Unification (타입 안전성 확보)

> **목표**: 프���젝트 전체에서 단일 VideoScript 타입 사용

| 순서 | Fix | 갭 ID | TDD 검증 |
|------|-----|-------|---------|
| B1 | VideoScript 타입 통일 (shared/types를 단일 소스로) | C3, I16 | Unit test: VideoScript 직렬화/역직렬화 |
| B2 | drizzle schema의 script 컬럼이 shared VideoScript 참조 | C3 | typecheck 통과 |
| B3 | platform_tokens에 userId 컬럼 추가 | I17 | Schema test |

### Wave C: Integration Wiring (연결 누락 수정)

> **목표**: 모든 모듈이 올바르게 연결되어 파이프라인이 동작

| 순서 | Fix | 갭 ID | TDD 검증 |
|------|-----|-------|---------|
| C-1 | Orchestrator 큐 이름을 queue.registry와 통일 | C7 | Integration test: job enqueue → worker receive |
| C-2 | Workers가 실제 서비스 모듈 호출하도록 수정 | C1 | Unit test: worker calls service (mock service) |
| C-3 | POST /contents가 orchestrator.startPipeline() 호출 | I15 | Integration test: API → orchestrator → queue |
| C-4 | translate.worker가 모든 플랫폼에 upload 전달 | I7 | Unit test: N개 플랫폼 × M개 언어 job 생성 |
| C-5 | OAuth redirect URI 기본값 수정 | C8 | Config test: URI 패턴 검증 |
| C-6 | /health/ready를 PUBLIC_PATHS에 추가 | I14 | API test: 인증 없이 200 응답 |

### Wave D: Shared Resource Management

> **목표**: Redis 연결 공유, 설정 통일

| 순서 | Fix | 갭 ID | TDD 검증 |
|------|-----|-------|---------|
| D1 | Redis 싱글턴 모듈 생성 + 라우트에서 공유 | C4 | Unit test: 동일 인스턴스 반환 확인 |
| D2 | security.config.ts의 corsConfig/rateLimitConfig ��제 사용 | I13 | Config test: 미들웨어가 config 객체 참조 |
| D3 | Content integrity SHA-256 해시 파이프라인 삽입 | I1 | Unit test: 파일 해시 생성/검증 |

### Wave E: Bug Fixes

| 순서 | Fix | 갭 ID | TDD 검증 |
|------|-----|-------|---------|
| E1 | orchestrator.ts retryCount 로직 분리 (qualityScore 오용 수정) | I4 | Unit test: retry에서 qualityScore 보존 확인 |
| E2 | ffmpeg.processor.ts 이중 convertFormat 제거 | I8 | Unit test: composeFinalVideo 호출 체인 검증 |

### Wave F: Core Tests (TDD Red-Green)

> **목표**: 핵심 모듈에 대한 테스트 작성

| 순서 | Test Target | 검증 내용 |
|------|-------------|----------|
| F1 | `shared/crypto.ts` | encrypt/decrypt 라운드트립, SHA-256, 잘못된 키 거부 |
| F2 | `shared/errors.ts` | 에러 계층 serialize, statusCode, isOperational |
| F3 | `core/state-machine.ts` | 모든 전이 허용/거부, terminal 상태, getNextStates |
| F4 | `core/pipeline.ts` | 순차 실행, 타임아웃, 롤백, 이벤트 발생 |
| F5 | `modules/auth/rbac.guard.ts` | 권한 체크, 와일드카드, 역할 기반 접근 |
| F6 | `modules/video/quality-gate.ts` | 품질 점수 계산, 임계값, 크리티컬 체크 |
| F7 | `modules/i18n/subtitle.generator.ts` | ASS/SRT/VTT 포맷 유효성 |
| F8 | `api/validators/*.ts` | Zod 스키마 검증 (valid/invalid 입력) |
| F9 | `modules/content/content.repository.ts` | CRUD (DB 필요 — integration test) |
| F10 | `api/routes/health.routes.ts` | 헬스체크 응답 형식 |

### Wave G: Deferred (이후 단계)

> 현재 구현 범위 밖이지만 추적 필요

| 갭 ID | 내용 | 이유 |
|-------|------|------|
| I2 | AppConfig 확장 (나머지 설정 항목) | 점진적 확장 가능 |
| I3 | TikTok/Instagram trend 소스 | API 접근 필요 |
| I5 | MFA (TOTP/WebAuthn) | Phase 2 기능 |
| I6 | Prometheus 모니터링 | Phase 5 기능 |
| I9 | Dead Letter Queue | Phase 3 기능 |
| I10 | 사용자 등록 엔드포인트 | Admin seeding으로 대체 가능 |

---

## 3. TDD 실행 규칙

```
모든 수정은 다음 사이클을 따릅니다:

1. RED   — 실패하는 테스트를 먼저 작성
2. GREEN — 테스트를 통과하는 최소 코드 작성
3. VERIFY — npx tsc --noEmit && npm test 통과 확인
4. NEXT  — 다음 항목으로 이동
```

### 테스트 파일 컨벤션

```
tests/
├── unit/
│   ├── shared/
│   │   ├── crypto.test.ts
│   │   └── errors.test.ts
│   ├── core/
│   │   ├── state-machine.test.ts
│   │   └── pipeline.test.ts
│   ├── modules/
│   │   ├── auth/rbac.test.ts
│   │   ├── video/quality-gate.test.ts
│   │   ├── i18n/subtitle.test.ts
│   │   └── content/repository.test.ts
│   ├── api/
│   │   └── validators.test.ts
│   └── workers/
│       └── worker-integration.test.ts
├── integration/
│   ├── api/health.test.ts
│   ├── pipeline/orchestrator.test.ts
│   └── db/content-crud.test.ts
└── e2e/
    └── (Phase 2)
```

---

## 4. 예상 수정 규모

| Wave | 파일 수정 | 파일 생성 | 예상 라인 |
|------|----------|----------|----------|
| A (Foundation) | 4 | 2 | ~100 |
| B (Types) | 3 | 0 | ~50 |
| C (Integration) | 7 | 0 | ~300 |
| D (Resources) | 4 | 1 | ~150 |
| E (Bugs) | 2 | 0 | ~30 |
| F (Tests) | 0 | 10 | ~1,500 |
| **합계** | **20** | **13** | **~2,130** |
