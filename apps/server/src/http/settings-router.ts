import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_ROUTES,
  COGNITIVE_API_ROUTES,
  PRIVACY_SETTINGS_API_ROUTES,
} from '@qiandu/shared';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import { parsePrivacyReadingSettings } from '../capabilities/privacy-settings.ts';
import { parseCognitiveSettings } from '../cognitive/cognitive-settings.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

export { parsePrivacyReadingSettings } from '../capabilities/privacy-settings.ts';

export async function handleSettingsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  capabilities: CapabilitiesService,
  respond: ApiResponseHelpers,
  methodNotAllowed: () => void,
  settingsChanged: () => void,
): Promise<boolean> {
  if (pathname === PRIVACY_SETTINGS_API_ROUTES.privacySettings) {
    if (method === 'GET' || method === 'HEAD')
      respond.sendJson(res, 200, capabilities.getPrivacyReadingSettings(), {
        headOnly,
      });
    else if (method === 'PATCH') {
      const input = parsePrivacyReadingSettings(await readJsonBody(req));
      respond.sendJson(
        res,
        200,
        capabilities.updatePrivacyReadingSettings(input),
      );
    } else methodNotAllowed();
    return true;
  }
  if (pathname === COGNITIVE_API_ROUTES.settings) {
    if (method === 'GET' || method === 'HEAD') {
      respond.sendJson(res, 200, capabilities.getCognitiveSettings(), {
        headOnly,
      });
    } else if (method === 'PATCH') {
      const input = parseCognitiveSettings(await readJsonBody(req));
      respond.sendJson(res, 200, capabilities.updateCognitiveSettings(input));
      settingsChanged();
    } else methodNotAllowed();
    return true;
  }
  if (pathname === API_ROUTES.settingsAiEnabled) {
    if (method !== 'PATCH') {
      methodNotAllowed();
      return true;
    }
    const body = await readJsonBody(req);
    if (typeof body.aiEnabled !== 'boolean') {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: 'Field "aiEnabled" must be a boolean.',
          retryable: false,
        },
      });
    } else {
      const result = capabilities.setAiEnabled(body.aiEnabled);
      settingsChanged();
      respond.sendJson(res, 200, result);
    }
    return true;
  }
  return false;
}
