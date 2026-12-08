import { STATUS_CODES } from 'node:http';
import Koa from 'koa';
import KoaRouter from 'koa-router';
import koaRange from 'koa-range';
import koaCors from "koa2-cors";
import koaBody from 'koa-body';
import _ from 'lodash';

import Exception from './exceptions/Exception.ts';
import Request from './request/Request.ts';
import Response from './response/Response.js';
import FailureBody from './response/FailureBody.ts';
import EX from './consts/exceptions.ts';
import logger from './logger.ts';
import config from './config.ts';

class Server {

    app;
    router;
    
    constructor() {
        this.app = new Koa();
        this.app.use(koaCors());
        // 范围请求支持
        this.app.use(koaRange);
        this.router = new KoaRouter({ prefix: config.service.urlPrefix });
        // 前置处理异常拦截
        this.app.use(async (ctx: any, next: Function) => {
            if(ctx.request.type === "application/xml" || ctx.request.type === "application/ssml+xml")
                ctx.req.headers["content-type"] = "text/xml";
            try { await next() }
            catch (err) {
                // Body parsers can attach the raw request body and excerpts to the error.
                // A client-side parsing failure needs only a status, not those details.
                const status = err?.status ?? err?.statusCode;
                const clientError = Number.isInteger(status) && status >= 400 && status < 500;
                if (clientError) logger.warn(`Request rejected (HTTP ${status})`);
                else logger.error(err);
                const failureBody = new FailureBody(clientError
                    ? { status, expose: true, message: STATUS_CODES[status] || 'Invalid request' } : err);
                new Response(failureBody).injectTo(ctx);
            }
        });
        // 载荷解析器支持
        this.app.use(koaBody(_.merge(_.clone(config.system.requestBody), { multipart: true })));
        this.app.on("error", (err: any) => {
            // 忽略连接重试、中断、管道、取消错误
            if (["ECONNRESET", "ECONNABORTED", "EPIPE", "ECANCELED"].includes(err.code)) return;
            logger.error(err);
        });
        logger.success("Server initialized");
    }

    /**
     * 附加路由
     * 
     * @param routes 路由列表
     */
    attachRoutes(routes: any[]) {
        routes.forEach((route: any) => {
            const prefix = route.prefix || "";
            for (let method in route) {
                if(method === "prefix") continue;
                if (!_.isObject(route[method])) {
                    logger.warn(`Router ${prefix} ${method} invalid`);
                    continue;
                }
                for (let uri in route[method]) {
                    const routePath = `${prefix}${uri}`;
                    const routeLabel = `${config.service.urlPrefix || ""}${routePath}`;
                    const isDashboard = /(?:^|\/)dashboard(?:\/|$)/.test(routePath);
                    this.router[method](routePath, async ctx => {
                        const logRequest = config.system.requestLog && !isDashboard;
                        if (logRequest) logger.info(`-> ${ctx.method} ${routeLabel}`);
                        const { request, response } = await this.#requestProcessing(ctx, route[method][uri]);
                        if (response != null && logRequest)
                            logger.info(`<- ${request.method} ${routeLabel} ${response.time - request.time}ms`);
                    });
                }
            }
            logger.info(`Route ${config.service.urlPrefix || ""}${prefix} attached`);
        });
        this.app.use(this.router.routes());
        this.app.use((ctx: any) => {
            const request = new Request(ctx);
            logger.debug(`-> ${request.method} [unmatched route]`);
            const failureBody = new FailureBody(
                new Exception(EX.SYSTEM_NOT_ROUTE_MATCHING, 'Route not found').setHTTPStatusCode(404)
            );
            const response = new Response(failureBody);
            response.injectTo(ctx);
            if(config.system.requestLog)
                logger.info(`<- ${request.method} [unmatched route] 404 ${response.time - request.time}ms`);
        });
    }

    /**
     * 请求处理
     * 
     * @param ctx 上下文
     * @param routeFn 路由方法
     */
    async #requestProcessing(ctx: any, routeFn: Function) {
        const request = new Request(ctx);
        try {
            const result = await routeFn(request);
            const response = Response.isInstance(result) ? result : new Response(result);
            response.injectTo(ctx);
            return { request, response };
        } catch (err) {
            logger.error(err);
            const response = new Response(new FailureBody(err));
            response.injectTo(ctx);
            return { request, response };
        }
    }

    /**
     * 监听端口
     */
    async listen() {
        const host = config.service.host;
        const port = config.service.port;
        await Promise.all([
            new Promise((resolve, reject) => {
                if(host === "0.0.0.0" || host === "localhost" || host === "127.0.0.1")
                    return resolve(null);
                this.app.listen(port, "localhost", err => {
                    if(err) return reject(err);
                    resolve(null);
                });
            }),
            new Promise((resolve, reject) => {
                this.app.listen(port, host, err => {
                    if(err) return reject(err);
                    resolve(null);
                });
            })
        ]);
        logger.success(`Server listening on port ${port} (${host})`);
    }

}

export default new Server();