import Body from './Body.ts';
import Exception from '../exceptions/Exception.ts';
import EX from '../consts/exceptions.ts';
import HTTP_STATUS_CODES from '../http-status-codes.ts';

export default class FailureBody extends Body {
    
    constructor(error: unknown, fallbackData?: any) {
        if (error instanceof Exception) {
            // Keep the existing application-level contract unless the handler set a status.
            super({
                code: error.errcode,
                message: error.errmsg,
                data: error.data === undefined ? fallbackData : error.data,
                statusCode: error.httpStatusCode,
            });
            return;
        }

        // Koa's parser reports expected HTTP errors using status/statusCode and expose.
        // Never return internal exception messages, paths, or arbitrary thrown strings.
        const httpError = error as { status?: number; statusCode?: number; expose?: boolean; message?: string } | null;
        const status = httpError?.status ?? httpError?.statusCode;
        const validStatus = Number.isInteger(status) && status >= 400 && status <= 599;
        const [code, internalMessage] = EX.SYSTEM_ERROR;
        super({
            code,
            message: validStatus && status < 500 && httpError?.expose === true && typeof httpError.message === 'string'
                ? httpError.message : internalMessage,
            data: fallbackData,
            statusCode: validStatus ? status : HTTP_STATUS_CODES.INTERNAL_SERVER_ERROR,
        });
    }

    static isInstance(value) {
        return value instanceof FailureBody;
    }

}