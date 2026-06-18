# Journal Trading Application - AI Agent Instructions

## Architecture Overview

This is a **trading journal application** built with:
- **Backend**: Strapi v5.34 (TypeScript) - headless CMS for managing trades and tags
- **Database**: PostgreSQL (prod) / SQLite (dev) - configured via `DATABASE_CLIENT` env var
- **Frontend**: Angular application (planned, not yet implemented)
- **External Integration**: Capital.com API for automated trade synchronization
- **Testing**: Manual testing strategy (no automated test suite)

The backend syncs trading data from Capital.com API via cron job and stores enriched trade journal entries with emotional tracking, screenshots, and lessons learned.

## Project Structure

```
journal-backend/
├── config/               # Strapi configuration (database, cron, middlewares)
│   └── cron-tasks.ts    # Every 1 minute: sync trades from Capital API
├── src/
│   └── api/             # Strapi content types (auto-generated structure)
│       ├── trade/       # Core entity: trading transactions with journaling
│       └── tag/         # Many-to-many relationship with trades
└── database/migrations/ # Schema migrations
```

## Development Workflows

### Starting the Application
```bash
cd journal-backend
npm run develop    # Development with auto-reload
npm run start      # Production mode
npm run build      # Build admin panel
```

**Critical**: PostgreSQL must be running locally (`brew services start postgresql@14`) or set `DATABASE_CLIENT=sqlite` in `.env`

### Database Setup
- Uses `env()` helper in [config/database.ts](journal-backend/config/database.ts) for environment variables
- Supports PostgreSQL, MySQL, and SQLite via `DATABASE_CLIENT` env var
- Default development: SQLite at `.tmp/data.db`
- Required env vars for PostgreSQL: `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USERNAME`, `DATABASE_PASSWORD`

### Environment Variables Setup
Required `.env` variables (see [.env.example](journal-backend/.env.example)):\n- **Strapi Core**: `HOST`, `PORT`, `APP_KEYS`, `API_TOKEN_SALT`, `ADMIN_JWT_SECRET`, `TRANSFER_TOKEN_SALT`, `JWT_SECRET`, `ENCRYPTION_KEY`
- **Capital.com API**: `CAPITAL_API_BASE_URL`, `CAPITAL_API_KEY`, `CAPITAL_API_IDENTIFIER`, `CAPITAL_API_PASSWORD`
- **Database** (optional for SQLite): `DATABASE_CLIENT`, `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USERNAME`, `DATABASE_PASSWORD`

### Adding New Content Types
Strapi auto-generates API structure. For new content types, create:
```
src/api/<content-type>/
├── content-types/<content-type>/schema.json  # Schema definition
├── controllers/<content-type>.ts             # HTTP handlers
├── services/<content-type>.ts                # Business logic
└── routes/<content-type>.ts                  # Route definitions
```

Example: [src/api/trade/](journal-backend/src/api/trade/) follows this pattern.

## Code Conventions

### Service Factory Pattern
All services/controllers/routes use Strapi factories:
```typescript
// Minimal default implementation
export default factories.createCoreService('api::trade.trade');

// Extended with custom methods
export default factories.createCoreService('api::trade.trade', ({ strapi }) => ({
    async customMethod() {
        // Custom logic here
    }
}));
```
See [src/api/trade/services/trade.ts](journal-backend/src/api/trade/services/trade.ts#L9-L122) for real-world custom service extension.

### Environment Variables
- **Config files**: Use `env()` helper (Strapi convention)
  ```typescript
  host: env('HOST', '0.0.0.0')  // Second param is default
  ```
- **Services**: Use `process.env.VARIABLE_NAME` directly (standard Node.js)
  ```typescript
  const apiKey = process.env.CAPITAL_API_KEY;
  ```

### Entity Service Pattern
Use `strapi.entityService` for database operations:
```typescript
// Find with filters
await strapi.entityService.findMany('api::trade.trade', {
    filters: { external_id: trade.reference }
});

// Create with auto-publish
await strapi.entityService.create('api::trade.trade', {
    data: { ...tradeData, publishedAt: new Date() }
});
```
All content types have `draftAndPublish: true` - set `publishedAt` to publish immediately.

## Critical Integration Points

### Capital.com API Sync
- **Trigger**: Cron job runs every 1 minute ([config/cron-tasks.ts](journal-backend/config/cron-tasks.ts))
- **Service method**: `strapi.service('api::trade.trade').syncTrades()`
- **Authentication**: 2-step process (session + security tokens)
  - Required env vars: `CAPITAL_API_BASE_URL`, `CAPITAL_API_KEY`, `CAPITAL_API_IDENTIFIER`, `CAPITAL_API_PASSWORD`
- **Sync logic**: Fetches last 90 days of trades, creates only if `external_id` doesn't exist
- **Data Integration Challenge**: Multiple Capital.com APIs must be combined to populate single Trade table
  - Currently uses: `/history/transactions`, `/history/activity`, `/positions`
  - Data from different endpoints needs to be merged before creating Trade records
- **Error handling**: Catches and logs to console (doesn't crash cron job)

### Data Model Notes
- **Trade**: Primary entity with 20+ fields including emotional tracking (`pre_trade_emotion`, `post_trade_emotion`)
- **Tag**: Many-to-many with Trade (relation field named `tag` on both sides - confusing naming)
- **Trade.screenshots**: Media field supporting multiple file types
- **Trade.external_id**: Unique constraint for deduplication during API sync

## Common Tasks

### Debugging API Sync Issues
1. Check cron is enabled: [config/server.ts](journal-backend/config/server.ts#L7-L9)
2. Verify env vars are set (CAPITAL_API_*)
3. Monitor console logs in dev mode (`npm run develop`)
4. Inspect [trade service](journal-backend/src/api/trade/services/trade.ts#L10-L120) for API response handling

### Modifying Trade Schema
Edit [src/api/trade/content-types/trade/schema.json](journal-backend/src/api/trade/content-types/trade/schema.json), then restart Strapi. TypeScript types auto-regenerate in [types/generated/](journal-backend/types/generated/).

### Adjusting Cron Schedule
Modify cron expression in [config/cron-tasks.ts](journal-backend/config/cron-tasks.ts#L2). Currently `*/1 * * * *` (every minute). Format: `minute hour day month weekday`.

## TypeScript Configuration
- **Target**: ES2019 (CommonJS modules)
- **Strict mode**: Disabled (`strict: false`)
- **Excludes**: admin files, tests, plugins (see [tsconfig.json](journal-backend/tsconfig.json#L29-L37))
- Never edit files in `dist/` - these are build outputs

## Known Patterns
- API responses logged to console for debugging: [trade.ts#L78](journal-backend/src/api/trade/services/trade.ts#L78)
- Date formatting for Capital API: ISO string without milliseconds ([trade.ts#L40-L42](journal-backend/src/api/trade/services/trade.ts#L40-L42))
- No frontend exists yet - this is purely a backend API + admin panel
