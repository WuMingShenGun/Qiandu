import { writeFileSync } from 'node:fs';
import { renderEndpointIndex } from './lib/endpoint-index.ts';

writeFileSync(
  new URL('../docs/api-endpoints.md', import.meta.url),
  renderEndpointIndex(),
);
