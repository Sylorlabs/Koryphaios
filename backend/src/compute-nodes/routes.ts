import { Elysia, t } from 'elysia';
import { requireLocalRouteAuth } from '../auth/local-route-auth';
import { NodeClientError } from './client';
import { computeNodeService, type ComputeNodeService } from './service';

function unauthorized(set: { status?: number | string }): { ok: false; error: string } {
  set.status = 401;
  return { ok: false, error: 'Unauthorized' };
}

function errorResponse(
  error: unknown,
  set: { status?: number | string },
): { ok: false; error: string; reason?: string; [key: string]: unknown } {
  if (error instanceof NodeClientError) {
    set.status = error.status;
    return { ...error.body, ok: false };
  }
  set.status = 500;
  return {
    ok: false,
    error: error instanceof Error ? error.message : 'Compute node request failed',
  };
}

export function createComputeNodeRoutes(service: ComputeNodeService = computeNodeService) {
  return (
    new Elysia({ prefix: '/api/compute-nodes' })
      // Enrollment is authenticated by the one-time invite token, never by the
      // local dashboard session: the remote daemon has no local session.
      .post('/enroll', async ({ request, body, server, set }) => {
        try {
          const remote = (
            server as { requestIP?: (req: Request) => { address?: string } | null } | undefined
          )?.requestIP?.(request);
          const host = remote?.address ?? '127.0.0.1';
          const data = await service.enroll({
            body: (body ?? {}) as Record<string, unknown>,
            host,
          });
          return { ok: true, data };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .get('/', async ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return { ok: true, data: { nodes: await service.listNodes() } };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .post(
        '/discover',
        async ({ request, body, set }) => {
          if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
          try {
            const timeout = body?.timeout_ms;
            const nodes = await service.discover(
              typeof timeout === 'number' && Number.isFinite(timeout) ? timeout : undefined,
            );
            return { ok: true, data: { nodes } };
          } catch (error) {
            return errorResponse(error, set);
          }
        },
        { body: t.Optional(t.Object({ timeout_ms: t.Optional(t.Number()) })) },
      )
      .post(
        '/invite',
        ({ request, body, set }) => {
          if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
          try {
            const targetOs = body?.target_os;
            return {
              ok: true,
              data: service.createInvite(
                targetOs === 'linux' || targetOs === 'macos' || targetOs === 'windows'
                  ? targetOs
                  : 'linux',
              ),
            };
          } catch (error) {
            return errorResponse(error, set);
          }
        },
        {
          body: t.Optional(t.Object({ target_os: t.Optional(t.String({ maxLength: 16 })) })),
        },
      )
      .post(
        '/setup-prompt',
        ({ request, body, set }) => {
          if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
          try {
            const targetOs = body?.target_os;
            return {
              ok: true,
              data: service.setupPrompt(
                targetOs === 'linux' || targetOs === 'macos' || targetOs === 'windows'
                  ? targetOs
                  : 'linux',
                typeof body?.invite_token === 'string' ? body.invite_token : undefined,
              ),
            };
          } catch (error) {
            return errorResponse(error, set);
          }
        },
        {
          body: t.Optional(
            t.Object({
              target_os: t.Optional(t.String({ maxLength: 16 })),
              invite_token: t.Optional(t.String({ maxLength: 128 })),
            }),
          ),
        },
      )
      .post(
        '/pair',
        async ({ request, body, set }) => {
          if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
          try {
            const data = await service.pair({
              host: body?.host,
              port: body?.port,
              token: body?.token,
              client_name: body?.client_name,
              name: body?.name,
            });
            return { ok: true, data };
          } catch (error) {
            return errorResponse(error, set);
          }
        },
        {
          body: t.Object({
            host: t.String({ maxLength: 255 }),
            port: t.Optional(t.Number({ minimum: 1, maximum: 65535 })),
            token: t.String({ maxLength: 256 }),
            client_name: t.Optional(t.String({ maxLength: 80 })),
            name: t.Optional(t.String({ maxLength: 80 })),
          }),
        },
      )
      .get('/machines', async ({ request, query, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          const nodeId =
            typeof (query as { node?: unknown })?.node === 'string'
              ? (query as { node: string }).node
              : undefined;
          return { ok: true, data: await service.listMachines(nodeId) };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .post('/machines', async ({ request, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return {
            ok: true,
            data: await service.createMachine((body ?? {}) as Record<string, unknown>),
          };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .delete('/machines/:nodeId/:machineId', async ({ request, params, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return {
            ok: true,
            data: await service.destroyMachine(params.nodeId, params.machineId),
          };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .post('/machines/:nodeId/:machineId/exec', async ({ request, params, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          const payload = (body ?? {}) as Record<string, unknown>;
          const data = await service.execMachine(params.nodeId, params.machineId, {
            command: typeof payload.command === 'string' ? payload.command : '',
            ...(Array.isArray(payload.args)
              ? { args: payload.args.filter((arg): arg is string => typeof arg === 'string') }
              : {}),
            ...(typeof payload.cwd === 'string' ? { cwd: payload.cwd } : {}),
            ...(typeof payload.timeout_ms === 'number' ? { timeout_ms: payload.timeout_ms } : {}),
          });
          return { ok: true, data };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .get('/:id/inspect', async ({ request, params, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return { ok: true, data: await service.inspect(params.id) };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .post('/:id/images', async ({ request, params, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          const payload = (body ?? {}) as Record<string, unknown>;
          return {
            ok: true,
            data: await service.registerImage(params.id, {
              path: typeof payload.path === 'string' ? payload.path : '',
              ...(typeof payload.display_name === 'string'
                ? { display_name: payload.display_name }
                : {}),
              ...(typeof payload.icon_id === 'string' ? { icon_id: payload.icon_id } : {}),
              ...(typeof payload.base_os === 'string' ? { base_os: payload.base_os } : {}),
            }),
          };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .patch('/:id/targets/:targetId', async ({ request, params, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return {
            ok: true,
            data: await service.overrideTarget(
              params.id,
              decodeURIComponent(params.targetId),
              (body ?? {}) as Record<string, unknown>,
            ),
          };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
      .delete('/:id', ({ request, params, set }) => {
        if (!requireLocalRouteAuth(request, set)) return unauthorized(set);
        try {
          return { ok: true, data: service.removeNode(params.id) };
        } catch (error) {
          return errorResponse(error, set);
        }
      })
  );
}

export const computeNodeRoutes = createComputeNodeRoutes();
