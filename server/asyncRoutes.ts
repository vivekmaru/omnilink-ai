import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
type Path = string | string[];
type Method = 'get' | 'head' | 'post' | 'put' | 'delete';

/**
 * Express 4 ignores what a handler returns, so an async handler that fails
 * outside its own try block would stop the whole server. This passes the error
 * to the error middleware instead, which answers with a 500.
 */
export function asyncHandler(handler: Handler): RequestHandler {
  return (req, res, next) => {
    // An empty error would tell Express to continue with the next handler.
    new Promise((resolve) => { resolve(handler(req, res, next)); })
      .catch((error: unknown) => { next(error || new Error('Request failed.')); });
  };
}

export type Routes = Record<Method, (path: Path, ...handlers: Handler[]) => void>;

/** Register routes on an app or router with every handler wrapped by `asyncHandler`. */
export function asyncRoutes(target: Pick<Router, Method>): Routes {
  const add = (method: Method) => (path: Path, ...handlers: Handler[]) => {
    target[method](path, ...handlers.map(asyncHandler));
  };
  return { get: add('get'), head: add('head'), post: add('post'), put: add('put'), delete: add('delete') };
}
