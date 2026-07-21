# @podgres/client

HTTP-native client for Podgres — edge Postgres on Cloudflare Workers.

```bash
npm install @podgres/client
```

```typescript
import { Podgres } from '@podgres/client';

const db = new Podgres({
  databaseId: 'my-db',
  apiKey: 'pod_v1_...',
});

const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [1]);
```
