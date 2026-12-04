import { acceptPoolSubmission, beginPoolSubmission, failPoolTask, finishPoolTask, observePoolHistory, poolCookie, rejectPoolSubmissionForCredits } from "../../lib/pool-task-context.ts";
import { PassThrough } from "stream";
import path from "path";
import _ from "lodash";
import mime from "mime";
import axios, { AxiosRequestConfig, AxiosResponse } from "axios";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import { createParser } from "eventsource-parser";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import browserTransport from "@/lib/browser-transport.ts";
import { normalizeCookieHeader, parseCookiePairs } from "@/lib/jimeng-cookie.ts";

export { parseCookiePairs } from "@/lib/jimeng-cookie.ts";

// 模型名称
const MODEL_NAME = "jimeng";
// 默认的AgentID
const DEFAULT_ASSISTANT_ID = 513695;
// 版本号
const VERSION_CODE = "5.8.0";
// 平台代码
const PLATFORM_CODE = "7";
// 设备ID
const DEVICE_ID = Math.random() * 999999999999999999 + 7000000000000000000;
// WebID
const WEB_ID = Math.random() * 999999999999999999 + 7000000000000000000;
// 用户ID
const USER_ID = util.uuid(false);
// 最大重试次数
const MAX_RETRY_COUNT = 3;
// 重试延迟
const RETRY_DELAY = 5000;
// 伪装headers
const FAKE_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Accept-Encoding": "gzip, deflate, br, zstd",
  "Accept-language": "zh-CN,zh;q=0.9",
  "Cache-control": "no-cache",
  Appid: `${DEFAULT_ASSISTANT_ID}`,
  Appvr: VERSION_CODE,
  Origin: "https://jimeng.jianying.com",
  Pragma: "no-cache",
  Priority: "u=1, i",
  Referer: "https://jimeng.jianying.com",
  Pf: PLATFORM_CODE,
  "Sec-Ch-Ua":
    '"Google Chrome";v="142", "Chromium";v="142", "Not_A Brand";v="24"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
};
// 文件最大大小
const FILE_MAX_SIZE = 100 * 1024 * 1024;

/**
 * 获取缓存中的access_token
 *
 * 目前jimeng的access_token是固定的，暂无刷新功能
 *
 * @param refreshToken 用于刷新access_token的refresh_token
 */
export async function acquireToken(refreshToken: string): Promise<string> {
  return refreshToken;
}

/**
 * 生成cookie
 */
export function generateCookie(refreshToken: string) {
  return [
    `_tea_web_id=${WEB_ID}`,
    `is_staff_user=false`,
    `store-region=cn-gd`,
    `store-region-src=uid`,
    `sid_guard=${refreshToken}%7C${util.unixTimestamp()}%7C5184000%7CMon%2C+03-Feb-2025+08%3A17%3A09+GMT`,
    `uid_tt=${USER_ID}`,
    `uid_tt_ss=${USER_ID}`,
    `sid_tt=${refreshToken}`,
    `sessionid=${refreshToken}`,
    `sessionid_ss=${refreshToken}`,
    `sid_tt=${refreshToken}`
  ].join("; ");
}

/**
 * 获取积分信息
 *
 * @param refreshToken 用于刷新access_token的refresh_token
 */
export async function getCredit(
  refreshToken: string,
  cookieOrOptions?: string | (AxiosRequestConfig & { cookie?: string })
) {
  const reqOptions: AxiosRequestConfig & { cookie?: string } =
    typeof cookieOrOptions === "string"
      ? { cookie: cookieOrOptions }
      : (cookieOrOptions || {});
  const balanceData = await request("POST", "/commerce/v1/benefits/user_credit", refreshToken, {
    ...reqOptions,
    data: {},
    headers: {
      Referer: "https://jimeng.jianying.com/ai-tool/image/generate",
      ...(reqOptions.headers || {}),
    }
  });
  const credit = balanceData?.credit;
  if (!credit || !['gift_credit', 'purchase_credit', 'vip_credit'].every(key =>
    typeof credit[key] === 'number' && Number.isFinite(credit[key]) && credit[key] >= 0)) {
    throw new Error('上游积分响应缺少有效余额，不能按零积分处理');
  }
  const { gift_credit, purchase_credit, vip_credit } = credit;
  const totalCredit = gift_credit + purchase_credit + vip_credit;
  logger.info(`\n积分信息: \n赠送积分: ${gift_credit}, 购买积分: ${purchase_credit}, VIP积分: ${vip_credit}`);
  return {
    giftCredit: gift_credit,
    purchaseCredit: purchase_credit,
    vipCredit: vip_credit,
    totalCredit,
    balance: totalCredit
  };
}


/**
 * 接收今日积分
 *
 * @param refreshToken 用于刷新access_token的refresh_token
 */
export async function receiveCredit(refreshToken: string, cookie?: string) {
  logger.info("正在收取今日积分...")
  const { cur_total_credits, receive_quota } = await request("POST", "/commerce/v1/benefits/credit_receive", refreshToken, {
    cookie,
    data: {
      time_zone: "Asia/Shanghai"
    },
    headers: {
      Referer: "https://jimeng.jianying.com/ai-tool/image/generate"
    }
  });
  logger.info(`\n今日${receive_quota}积分收取成功\n剩余积分: ${cur_total_credits}`);
  return cur_total_credits;
}

/**
 * 生成风控缓存键
 *
 * 风控按模型链路判定，而图片与视频共用 /mweb/v1/aigc_draft/generate 这一个路径，
 * 因此缓存键必须带上请求体里的 root_model，避免视频触发的风控把图片请求也带进浏览器。
 *
 * @param uri 请求路径
 * @param data 请求体
 */
export function getRiskControlKey(uri: string, data: any) {
  let rootModel = "";
  try {
    const payload = typeof data === "string" ? JSON.parse(data) : data;
    rootModel = payload?.extend?.root_model || "";
  } catch {
    // 请求体解析失败时退化为按路径缓存
  }
  return rootModel ? `${uri}#${rootModel}` : uri;
}

/**
 * 请求jimeng
 *
 * @param method 请求方法
 * @param uri 请求路径
 * @param params 请求参数
 * @param headers 请求头
 */
export async function request(
  method: string,
  uri: string,
  refreshToken: string,
  options: AxiosRequestConfig & { cookie?: string; maxRetries?: number } = {}
) {
  const token = await acquireToken(refreshToken);
  const cookie = normalizeCookieHeader(poolCookie(refreshToken, options.cookie), generateCookie(token));
  const deviceTime = util.unixTimestamp();
  const sign = util.md5(
    `9e2c|${uri.slice(-7)}|${PLATFORM_CODE}|${VERSION_CODE}|${deviceTime}||11ac`
  );

  const fullUrl = `https://jimeng.jianying.com${uri}`;
  const requestParams = {
    aid: DEFAULT_ASSISTANT_ID,
    device_platform: "web",
    region: "CN",
    webId: WEB_ID,
    ...(options.params || {}),
  };

  const headers = {
    ...FAKE_HEADERS,
    Cookie: cookie,
    "Device-Time": deviceTime,
    Sign: sign,
    "Sign-Ver": "1",
    ...(options.headers || {}),
  };

  logger.info(`发送请求: ${method.toUpperCase()} ${fullUrl}`);
  logger.info(`请求参数字段: ${Object.keys(requestParams).join(",")}`);
  logger.info(`请求数据字段: ${Object.keys(options.data && typeof options.data === "object" ? options.data : {}).join(",")}`);

  // 浏览器传输：流式响应（对话类接口）保持直连，其余接口按配置决定是否走浏览器
  const canUseBrowser = browserTransport.enabled && options.responseType != "stream";
  const riskControlKey = getRiskControlKey(uri, options.data);
  const useBrowser = canUseBrowser && browserTransport.shouldUse(riskControlKey);

  // 添加重试逻辑
  let retries = 0;
  const isSubmission = uri.split("?")[0] === "/mweb/v1/aigc_draft/generate";
  const maxRetries = isSubmission ? 0 : options.maxRetries ?? 3;
  if (isSubmission) beginPoolSubmission(options.data?.submit_id);
  const acceptResponse = async (response: any) => {
    if (response.status >= 400) throw new Error(`上游 HTTP ${response.status}`);
    const returnedTask = response.data?.data?.aigc_data;
    if (isSubmission && String(response.data?.ret) !== '0' && (returnedTask?.history_record_id || returnedTask?.task?.task_id)) {
      throw new Error('上游拒单响应同时包含任务标识，需要保留原账号确认');
    }
    const data = checkResult(response);
    if (isSubmission) {
      const id = data?.aigc_data?.history_record_id || data?.aigc_data?.task?.task_id;
      acceptPoolSubmission(id ? String(id) : undefined);
    }
    if (uri.split("?")[0] === "/mweb/v1/get_history_by_ids") await observePoolHistory(data, options.data?.history_ids || options.data?.submit_ids || []);
    return data;
  };
  let lastError = null;

  while (retries <= maxRetries) {
    try {
      if (retries > 0) {
        logger.info(`第 ${retries} 次重试请求: ${method.toUpperCase()} ${fullUrl}`);
        // 重试前等待一段时间
        await new Promise(resolve => setTimeout(resolve, 1000 * retries));
      }

      const response = useBrowser
        ? await browserTransport.request({
            method,
            url: fullUrl,
            params: requestParams,
            headers,
            data: options.data,
            cookiePairs: parseCookiePairs(cookie),
          })
        : await axios.request({
            method,
            url: fullUrl,
            params: requestParams,
            headers: headers,
            timeout: 45000, // 增加超时时间到45秒
            validateStatus: () => true, // 允许任何状态码
            ..._.omit(options, "params", "headers", "maxRetries"),
          });

      // 记录响应状态和头信息
      logger.info(`响应状态: ${response.status} ${response.statusText}`);

      // 流式响应直接返回response
      if (options.responseType == "stream") return response;

      // 响应中可能包含提示词、素材地址或临时签名，日志只记录状态。
      logger.info(`响应业务状态: ${String(response.data?.ret ?? response.data?.code ?? "unknown")}`);

      // 检查HTTP状态码
      if (response.status >= 400) {
        logger.warn(`HTTP错误: ${response.status} ${response.statusText}`);
        if (retries < maxRetries) {
          retries++;
          continue;
        }
      }

      try {
        return await acceptResponse(response);
      } catch (error) {
        // 上游风控拒绝：该接口需要浏览器端签名，改用浏览器传输重试一次
        const riskControl =
          error instanceof APIException && error.compare(EX.API_RISK_CONTROL_REJECTED);
        if (!riskControl || !canUseBrowser || useBrowser || browserTransport.mode != "auto")
          throw error;
        logger.warn(
          `模型链路 ${riskControlKey} 被上游风控拦截，改用浏览器传输重试；也可设置 JIMENG_BROWSER_TRANSPORT=always 直接走浏览器`
        );
        try {
          const browserResponse = await browserTransport.request({
            method,
            url: fullUrl,
            params: requestParams,
            headers,
            data: options.data,
            cookiePairs: parseCookiePairs(cookie),
          });
          logger.info(`响应状态: ${browserResponse.status} ${browserResponse.statusText}`);
          logger.info(`响应业务状态: ${String(browserResponse.data?.ret ?? "unknown")}`);
          // 传输确实可用才记住该模型链路，避免把不可用的浏览器传输固化下来
          browserTransport.markRequired(riskControlKey);
          return await acceptResponse(browserResponse);
        } catch (browserError: any) {
          // 仅在确认未发送浏览器请求（缺少 playwright-core）时保留原始风控拒绝；
          // 网络超时、HTTP 异常或响应缺 ID 都可能已被受理，必须透传 fallback 错误以保留 unknown 状态。
          if (browserError instanceof APIException) throw browserError;
          if (typeof browserError?.message === "string" && browserError.message.includes("缺少依赖 playwright-core")) {
            logger.error("浏览器传输不可用，保留原始风控错误");
            throw error;
          }
          logger.error("浏览器传输回退失败，保留待确认状态");
          throw browserError;
        }
      }
    }
    catch (error) {
      lastError = error;
      logger.error(`请求失败 (尝试 ${retries + 1}/${maxRetries + 1})`);

      // 如果是网络错误或超时，尝试重试
      const message = typeof error?.message === 'string' ? error.message : '';
      if ((error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' ||
        message.includes('timeout') || message.includes('network')) &&
        retries < maxRetries) {
        retries++;
        continue;
      }

      // 其他错误直接抛出
      break;
    }
  }

  // 所有重试都失败了，抛出最后一个错误
  logger.error(`请求失败，已重试 ${retries} 次`);
  if (lastError.response) {
    logger.error(`响应状态: ${lastError.response.status}`);

  }
  if (isSubmission) {
    if (lastError instanceof APIException && lastError.compare(EX.API_IMAGE_GENERATION_INSUFFICIENT_POINTS)) {
      if (!rejectPoolSubmissionForCredits()) await finishPoolTask("failed", "上游明确拒绝生成");
    } else if (lastError instanceof APIException && lastError.compare(EX.API_RISK_CONTROL_REJECTED)) await finishPoolTask("failed", "上游明确拒绝生成");
    else await failPoolTask();
  }
  throw lastError;
}

/**
 * 预检查文件URL有效性
 *
 * @param fileUrl 文件URL
 */
export async function checkFileUrl(fileUrl: string) {
  if (util.isBASE64Data(fileUrl)) return;
  try {
    const host = new URL(fileUrl).hostname;
    if (host === "qiniu.dr.zxuv.cn" || host.endsWith(".qiniu.dr.zxuv.cn")) {
      logger.info("跳过七牛资源 HEAD 预检，直接下载");
      return;
    }
  } catch {}
  const result = await axios.head(fileUrl, {
    timeout: 60000,
    validateStatus: () => true,
  });
  if (result.status >= 400)
    throw new APIException(
      EX.API_FILE_URL_INVALID,
      `File ${fileUrl} is not valid: [${result.status}] ${result.statusText}`
    );
  // 检查文件大小
  if (result.headers && result.headers["content-length"]) {
    const fileSize = parseInt(result.headers["content-length"], 10);
    if (fileSize > FILE_MAX_SIZE)
      throw new APIException(
        EX.API_FILE_EXECEEDS_SIZE,
        `File ${fileUrl} is not valid`
      );
  }
}

/**
 * 上传文件
 *
 * @param refreshToken 用于刷新access_token的refresh_token
 * @param fileUrl 文件URL或BASE64数据或本地路径
 * @param isVideoImage 是否是用于视频图像
 * @returns 上传结果，包含image_uri
 */
export async function uploadFile(
  refreshToken: string,
  fileUrl: string,
  isVideoImage: boolean = false
): Promise<{ image_uri: string; uri: string }> {
  // 只显示类型信息，不显示完整的base64内容
  const fileDesc = fileUrl.startsWith('data:')
    ? `base64图片(${fileUrl.length}字符)`
    : /^https?:\/\//i.test(fileUrl) ? '网络图片' : '本地图片';
  logger.info(`开始上传文件: ${fileDesc}`);

  // 获取文件内容
  let fileData: Buffer;
  let filename: string;

  if (util.isBASE64Data(fileUrl)) {
    // BASE64 数据
    const mimeType = util.extractBASE64DataFormat(fileUrl);
    const ext = mime.getExtension(mimeType || 'image/png');
    filename = `${util.uuid()}.${ext}`;
    fileData = Buffer.from(util.removeBASE64DataHeader(fileUrl), "base64");
  } else if (fileUrl.startsWith('http://') || fileUrl.startsWith('https://')) {
    // 网络URL
    await checkFileUrl(fileUrl);
    filename = path.basename(fileUrl).split('?')[0] || `${util.uuid()}.jpg`;
    const response = await axios.get(fileUrl, {
      responseType: "arraybuffer",
      maxContentLength: FILE_MAX_SIZE,
      timeout: 60000,
    });
    fileData = Buffer.from(response.data);
  } else {
    // 本地文件路径
    const fs = await import('fs');
    const absolutePath = path.resolve(fileUrl);
    if (!fs.existsSync(absolutePath)) {
      throw new APIException(EX.API_FILE_URL_INVALID, `文件不存在: ${absolutePath}`);
    }
    filename = path.basename(fileUrl);
    fileData = fs.readFileSync(absolutePath);
  }

  logger.info(`文件大小: ${fileData.length} bytes`);

  // 获取上传令牌
  // 旧版网页端的视频参考图使用 video_cover 场景；新版接口有时只接受数字场景 2。
  // 先尝试视频场景，失败后回退到当前通用场景，兼容两代接口。
  const uploadScenes: Array<string | number> = isVideoImage
    ? ["video_cover", 2]
    : [2];
  let uploadAuth: any = null;
  let lastUploadAuthError: any = null;
  for (const scene of uploadScenes) {
    try {
      uploadAuth = await request(
        'POST',
        '/mweb/v1/get_upload_token?aid=513695&da_version=3.2.2&aigc_features=app_lip_sync',
        refreshToken,
        { data: { scene } }
      );
      if (uploadAuth?.access_key_id) break;
    } catch (error) {
      lastUploadAuthError = error;
      logger.warn(`获取${isVideoImage ? "视频参考图" : "图片"}上传令牌失败，尝试兼容场景`);
    }
  }

  if (!uploadAuth || !uploadAuth.access_key_id) {
    throw new APIException(EX.API_REQUEST_FAILED, '获取上传凭证失败，账号可能已掉线');
  }

  logger.info('获取上传令牌成功');

  // 计算文件CRC32 - 注意：需要转换为无符号整数再转十六进制
  // crc-32 包返回有符号整数，需要 >>> 0 转换为无符号
  const crc32Value = util.crc32(fileData);
  const imageCrc32 = (crc32Value >>> 0).toString(16);
  logger.info(`文件CRC32: ${imageCrc32}`);

  let imageUri = '';
  let lastUploadStageError: any = null;
  for (let uploadAttempt = 0; uploadAttempt < 3; uploadAttempt++) {
    try {
      const getUploadImageProofRequestParams = {
        Action: 'ApplyImageUpload',
        FileSize: fileData.length,
        ServiceId: 'tb4s082cfz',
        Version: '2018-08-01',
        s: util.generateRandomString({ length: 11, charset: 'alphanumeric' }),
      };
      const requestHeadersInfo = await generateAWSAuthorizationHeader(
        uploadAuth.access_key_id,
        uploadAuth.secret_access_key,
        uploadAuth.session_token,
        'cn-north-1',
        'imagex',
        'GET',
        getUploadImageProofRequestParams,
      );
      const uploadImgRes = await axios.get(
        'https://imagex.bytedanceapi.com/?' + new URLSearchParams(getUploadImageProofRequestParams as any).toString(),
        { headers: requestHeadersInfo, timeout: 20000 }
      );
      if (uploadImgRes.data?.['Response ']?.hasOwnProperty('Error')) {
        throw new APIException(EX.API_REQUEST_FAILED, uploadImgRes.data['Response ']['Error']['Message']);
      }
      const UploadAddress = uploadImgRes.data.Result.UploadAddress;
      const uploadHosts: string[] = Array.isArray(UploadAddress.UploadHosts) && UploadAddress.UploadHosts.length > 0
        ? UploadAddress.UploadHosts
        : [UploadAddress.UploadHosts[0]];
      const host = uploadHosts[uploadAttempt % uploadHosts.length];
      const uploadImgUrl = `https://${host}/upload/v1/${UploadAddress.StoreInfos[0].StoreUri}`;
      logger.info(`开始上传图片 (第 ${uploadAttempt + 1}/3 次)`);
      const imageUploadRes = await axios.post(
        uploadImgUrl,
        fileData,
        {
          headers: {
            Authorization: UploadAddress.StoreInfos[0].Auth,
            'Content-Crc32': imageCrc32,
            'Content-Type': 'application/octet-stream',
          },
          timeout: 25000,
        }
      );
      if (imageUploadRes.data.code !== 2000) {
        throw new APIException(EX.API_REQUEST_FAILED, imageUploadRes.data.message || '上传文件失败');
      }
      logger.info('图片上传成功，提交上传');
      const commitImgParams = {
        Action: 'CommitImageUpload',
        FileSize: fileData.length,
        ServiceId: 'tb4s082cfz',
        Version: '2018-08-01',
      };
      const commitImgContent = {
        SessionKey: UploadAddress.SessionKey,
      };
      const commitImgHead = await generateAWSAuthorizationHeader(
        uploadAuth.access_key_id,
        uploadAuth.secret_access_key,
        uploadAuth.session_token,
        'cn-north-1',
        'imagex',
        'POST',
        commitImgParams,
        commitImgContent,
      );
      const commitImg = await axios.post(
        'https://imagex.bytedanceapi.com/?' + new URLSearchParams(commitImgParams as any).toString(),
        commitImgContent,
        {
          headers: {
            ...commitImgHead,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      );
      if (commitImg.data?.['Response ']?.hasOwnProperty('Error')) {
        throw new APIException(EX.API_REQUEST_FAILED, commitImg.data['Response ']['Error']['Message']);
      }
      imageUri = commitImg.data.Result.Results[0].Uri;
      break;
    } catch (uploadErr: any) {
      lastUploadStageError = uploadErr;
      logger.warn(`图片上传阶段失败 (第 ${uploadAttempt + 1}/3 次)`);
    }
  }
  if (!imageUri) {
    throw lastUploadStageError || new APIException(EX.API_REQUEST_FAILED, '上传文件超时或失败');
  }
  logger.info("文件上传成功");

  return {
    image_uri: imageUri,
    uri: imageUri,
  };
}

/**
 * 生成AWS授权请求头
 */
async function generateAWSAuthorizationHeader(
  accessKeyID: string,
  secretAccessKey: string,
  sessionToken: string,
  region: string,
  service: string,
  requestMethod: string,
  requestParams: any,
  requestBody: any = {},
): Promise<Record<string, string>> {
  const crypto = await import('crypto');

  // 获取当前ISO时间
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:\-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
  const amzDay = amzDate.substring(0, 8);

  // 构建请求头
  const requestHeaders: Record<string, string> = {
    'X-Amz-Date': amzDate,
    'X-Amz-Security-Token': sessionToken,
  };

  if (Object.keys(requestBody).length > 0) {
    requestHeaders['X-Amz-Content-Sha256'] = crypto
      .createHash('sha256')
      .update(JSON.stringify(requestBody))
      .digest('hex');
  }

  // 生成签名
  const credentialString = `${amzDay}/${region}/${service}/aws4_request`;

  const signedHeaders = Object.keys(requestHeaders)
    .map(k => k.toLowerCase())
    .sort()
    .join(';');

  const canonicalHeaders = Object.keys(requestHeaders)
    .sort()
    .map(k => `${k.toLowerCase()}:${requestHeaders[k]}`)
    .join('\n') + '\n';

  const bodyHash = Object.keys(requestBody).length > 0
    ? crypto.createHash('sha256').update(JSON.stringify(requestBody)).digest('hex')
    : crypto.createHash('sha256').update('').digest('hex');

  const canonicalRequest = [
    requestMethod.toUpperCase(),
    '/',
    new URLSearchParams(requestParams).toString(),
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialString,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  // 生成签名密钥
  const kDate = crypto.createHmac('sha256', 'AWS4' + secretAccessKey).update(amzDay).digest();
  const kRegion = crypto.createHmac('sha256', kDate).update(region).digest();
  const kService = crypto.createHmac('sha256', kRegion).update(service).digest();
  const signingKey = crypto.createHmac('sha256', kService).update('aws4_request').digest();

  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyID}/${credentialString}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    ...requestHeaders,
    'Authorization': authorization,
  };
}

/**
 * 检查请求结果
 *
 * @param result 结果
 */
export function checkResult(result: AxiosResponse) {
  const { ret, errmsg, data } = result.data;
  if (!_.isFinite(Number(ret))) return result.data;
  if (String(ret) === '0') return data;
  
  // 记录详细的API错误信息
  logger.error(`❌ [API错误] 错误码: ${ret}`);
  
  // 即梦积分不足错误码：5000 (旧) 或 1006 (新)
  if (String(ret) === '5000' || String(ret) === '1006')
    throw new APIException(EX.API_IMAGE_GENERATION_INSUFFICIENT_POINTS, `[积分不足]: ${errmsg} (错误码: ${ret})`);

  // 上游风控拦截：Seedance 2.0 pro/fast 等链路要求携带浏览器端 SDK 生成的 a_bogus/msToken 签名
  if (ret === '4013' || ret === '1019')
    throw new APIException(EX.API_RISK_CONTROL_REJECTED, `[风控拦截]: ${errmsg} (错误码: ${ret})`).setData({
      ret,
      errmsg,
      fail_code: result.data?.fail_code,
      fail_starling_key: result.data?.fail_starling_key,
      logid: result.data?.logid,
    });

  throw new APIException(EX.API_REQUEST_FAILED, `[请求失败]: ${errmsg} (错误码: ${ret})`);
}

/**
 * Token切分
 *
 * @param authorization 认证字符串
 */
export function tokenSplit(authorization: string) {
  return authorization
    .replace(/^Bearer\s+/i, "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
}

/**
 * 获取Token存活状态
 */
export async function getTokenLiveStatus(refreshToken: string) {
  const result = await request(
    "POST",
    "/passport/account/info/v2",
    refreshToken,
    {
      params: {
        account_sdk_source: "web",
      },
    }
  );
  try {
    const { user_id } = checkResult(result);
    return !!user_id;
  } catch (err) {
    return false;
  }
}
