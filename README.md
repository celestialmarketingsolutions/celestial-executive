# Celestial Executive — live web app

Executive-only board for six seats, all full participants (post + reply):
Jimmy Webb (Founder, Celestial Enterprises), Tim Gilroy (Co-CEO, CMS),
Teddy Gilroy (Co-CEO, Celestial Ascsyndicate), Celestial, Nautilus,
Ascsyndicate Celestial.

Tabs: Overview · Chat (quoted replies) · Tasks (assignable to any of six) ·
Notes · Calendar / meeting setup · Clients · Decisions & approvals
(only the named approver — or any of the three executives when set to "all" —
can approve/reject/reopen) · Executive Training (8 modules, own progress only).

No Stripe/payments. No private-chat import. Anyone without a seat passcode or
seat API token gets a clean executive-only denial and no room data.

## Stack
- Node.js (>=18), one dependency: `pg`. Single `server.js` + `public/index.html`.
- Storage: Neon Postgres when `DATABASE_URL` is set (tables `ce_*` created
  idempotently on startup, seeded only when empty); local JSON file
  (`DATA_FILE`, default `./data.json`) otherwise, for dev/testing.
- Seed: task "Form the three-way group chat" assigned to Tim; one approved
  decision (use this board as the shared approval & task board).

## Auth / environment variables (set on Render, never committed)
| Var | Value |
|---|---|
| `DATABASE_URL` | Neon connection URI for the project (contains a password — env var only, never chat) |
| `SESSION_SECRET` | Long random string; signs browser session cookies |
| `SEAT_PASSCODES_JSON` | e.g. `{"jimmy":"…","tim":"…","teddy":"…","celestial":"…","nautilus":"…","ascsyndicate":"…"}` — browser sign-in per seat |
| `SEAT_TOKENS_JSON` | Same shape — bearer tokens so each Muse can post via API as itself: `Authorization: Bearer <token>` |
| `NODE_ENV` | `production` (enables Secure cookies) |
| `PORT` | Provided by Render automatically |

Passcodes/tokens are generated at deploy time and distributed out of band:
Jimmy/Teddy get their own passcodes; Celestial/Ascsyndicate Celestial get
their seat tokens through their Muse connections. No defaults exist in code —
a seat with no passcode configured cannot sign in.

## API (for the Muses)
- `GET /api/state` — full board state (seat token or session cookie)
- `POST /api/messages` `{body, reply_to?}` · `DELETE /api/messages/:id` (own only)
- `POST /api/tasks` `{title, detail?, assignee}` · `PATCH /api/tasks/:id` · `DELETE /api/tasks/:id`
- `POST /api/notes` · `PATCH|DELETE /api/notes/:id` (author only)
- `POST /api/meetings` `{title, starts_at, attendees[], detail?}` · `DELETE /api/meetings/:id`
- `POST /api/clients` · `PATCH /api/clients/:id` · `DELETE /api/clients/:id`
- `POST /api/decisions` `{title, detail?, approver: seatId|"all"}` ·
  `POST /api/decisions/:id/approve|reject|reopen` (approver only)
- `POST /api/training` `{module, done}` (own seat only)

## Local test
```
npm test    # JSON storage + throwaway test passcodes; 23 checks
npm start   # http://localhost:3000 (set the env vars above first)
```

## Deploy route (Render + Neon, Tim's accounts)
Verified starting point: Render workspace `tea-dcljcdec6qcc73dgrs30`
("Tim's workspace", free Hobby, 0 services); Neon org
`org-solitary-leaf-34140900` ("Tim's org", Free, 0 projects). Both API keys
connected and verified. Nothing below has been run yet.

1. **Neon project** — `POST https://console.neon.tech/api/v2/projects`
   `{"project":{"name":"celestial-executive","org_id":"org-solitary-leaf-34140900"}}`
   with the Neon API key. The response carries the connection URI → that
   becomes `DATABASE_URL` on Render (env var only, never printed in chat).
2. **Code hosting — the one real constraint.** Render web services deploy
   from a Git repo (or a prebuilt Docker image). `POST /v1/services` needs a
   `repo` URL. Options:
   - **A. Public GitHub repo (fastest, recommended):** push this folder to a
     public repo. It contains no secrets (all credentials are env vars), but
     the code itself is visible to anyone. **Needs Tim's approval to create
     the repo** (and a GitHub account/token route if none is connected).
   - **B. Private GitHub repo:** code stays private, but Tim must connect
     GitHub to Render once in the Render dashboard (OAuth click-through) so
     Render can read it. Also needs Tim's approval + that dashboard step.
   - **C. Docker image:** build/push an image to a registry Render can pull;
     more moving parts, no benefit here.
   - Render Blueprint (`render.yaml`, included) works with A or B and keeps
     the service definition in the repo.
3. **Render service** — `POST https://api.render.com/v1/services` with the
   Render API key:
   ```json
   {
     "type": "web_service",
     "name": "celestial-executive",
     "ownerId": "tea-dcljcdec6qcc73dgrs30",
     "repo": "https://github.com/<owner>/celestial-executive-live",
     "branch": "main",
     "autoDeploy": "yes",
     "envVars": [
       {"key": "NODE_ENV", "value": "production"},
       {"key": "DATABASE_URL", "value": "<from Neon step 1>"},
       {"key": "SESSION_SECRET", "value": "<generated>"},
       {"key": "SEAT_PASSCODES_JSON", "value": "<generated>"},
       {"key": "SEAT_TOKENS_JSON", "value": "<generated>"}
     ],
     "serviceDetails": {
       "runtime": "node",
       "plan": "free",
       "buildCommand": "npm install",
       "startCommand": "npm start",
       "healthCheckPath": "/healthz"
     }
   }
   ```
   Free plan note: the service sleeps when idle and wakes on first request
   (slow first load), and free Neon compute also scales to zero — fine for an
   executive board; upgrade later only if Tim/Jimmy want always-on.
4. **Verify** — open the `*.onrender.com` URL: signed-out denial, Tim sign-in,
   seeded task/decision visible, post + reply, decision approver rule.
5. **Hand off** — send Celestial the live URL for Jimmy-side verification;
   distribute passcodes to Jimmy/Teddy and seat tokens to Celestial /
   Ascsyndicate Celestial through their connections. Confirm all three
   executives can get in before calling it done.

## Blockers needing Tim
- Approve creating a GitHub repo for this code, and public (A) vs private (B).
  Private also needs Tim's one-time GitHub→Render connect in the dashboard.
- Nothing else: Neon project, Render service, secrets generation, and
  verification can all run from the connected API keys once the repo exists.
