# Diagnostika CI pro PR #206 (výchozí stav `master` @ `560ea44`)

> **Stav:** PR #206 (`https://github.com/NexusSync-Systems/nexus-sync/pull/206`) **nelze v tomto prostředí opravit**, protože sandbox nemá přístup k GitHub API, logům GitHub Actions ani k větvi/diffu PR #206. V repozitáři je k dispozici pouze mělký klon větve `master` na commitu `560ea44` (`feat(security): harden CORS configuration across API, Socket.IO, and runtime audit (#204)`).
>
> Produkční ani testovací kód na `master` proto nebyl naslepo upraven.

## 1. Reálně ověřené kontroly na `master` (`560ea44`)

V izolovaném Docker sandboxu (Node `v22.24.0`) byly spuštěny všechny CI brány, které nevyžadují PostgreSQL, Playwright ani externí binárku `gitleaks`:

| Brána / job | Příkaz | Výsledek |
| --- | --- | --- |
| Secret scan (`test`) | `npm run security:secrets` | **PASS** (`681 tracked/non-ignored files checked`) |
| Server instalace + Prisma (`test`) | `cd server && npm ci --no-audit --no-fund && npx prisma generate` | **PASS** |
| Server lint (`test`) | `cd server && npm run lint -- --quiet` | **PASS** |
| Server bezpečnostní testy (`test`) | `cd server && npm run test:security` | **PASS** (2/2 suites, 48/48 testů) |
| Server unit/integrační testy (`test`) | `cd server && npm test` | **PASS** (78/78 suites, 682/682 testů vč. `corsOrigins.test.js`, `auditMiddleware.test.js`, `runtimeSecretsAudit.test.js`) |
| Klient instalace (`build-client`) | `cd client && npm install --legacy-peer-deps --no-audit --no-fund` | **PASS** |
| Klient lint (`build-client`) | `cd client && npm run lint` | **PASS** (0 errors, 54 warnings) |
| Klient testy, překlady, CSS, build (`build-client`) | `cd client && npm run test && npm run check:translations && npm run check:css-vars && npx vite build` | **PASS** (`exitCode: 0`) |

Výsledek vylučuje, že by některá z výše uvedených bran byla rozbitá už na samotném `masteru` (`560ea44`).

## 2. Brány, které v sandboxu nešlo spustit

- **`ci.yml` → `schema-drift`**: vyžaduje běžící PostgreSQL 16 (`npx prisma migrate deploy` + `npx prisma migrate diff --exit-code`).
- **`ci.yml` → `e2e-tests`** (připíchnuto na `ubuntu-24.04`): vyžaduje PostgreSQL, `prisma:seed`, spuštěný backend na `:3000`, build klienta s `VITE_API_URL=https://nexus-e2e.invalid/api` a Playwright Chromium (`npm run test:api`, `npm run test:all:e2e`).
- **`bezpecnost.yml` → `kontrola` (`gitleaks`)**: jediný blokující krok bezpečnostního workflow (`gitleaks detect --config .gitleaks.toml --source . --no-git --max-target-megabytes 5 --redact --exit-code 1`).

## 3. Co ověřit po získání přístupu k PR #206

1. Načíst přesný stav a log selhávajících kroků:
   ```bash
   gh pr checks 206
   gh pr diff 206
   gh run view <run_id> --log-failed
   ```
2. Porovnat změněné soubory v PR #206 vůči `master` (`560ea44`):
   - **Pokud selže `test`:** zkontrolovat kolizi s #204 (`server/src/utils/corsOrigins.js`, `server/src/app.js`, `server/src/services/socket.js`, `server/tests/corsOrigins.test.js` — např. druhý hardcoded seznam originů nebo vlastní HTTP hlavička chybějící v `CORS_ALLOWED_HEADERS`).
   - **Pokud selže `schema-drift`:** ověřit, že změna `server/prisma/schema.prisma` má odpovídající migraci v `server/prisma/migrations/`.
   - **Pokud selže `build-client`:** zkontrolovat chybějící překladový klíč (`check:translations`), nedefinovanou CSS proměnnou (`check:css-vars`), ESLint chybu nebo pád Vitestu.
   - **Pokud selže `e2e-tests`:** zkontrolovat `server.log`, timeout startu backendu nebo regresi v `test:api` / `test:all:e2e`.
   - **Pokud selže `bezpecnost`:** zkontrolovat, zda jde o skutečné tajemství, planý poplach bez výjimky v `.gitleaks.toml`, nebo přechodný výpadek stažení `gitleaks`.
3. Provést minimální cílenou opravu přímo ve větvi PR #206 (případně rebase na `master`) a znovu spustit odpovídající kontroly.
