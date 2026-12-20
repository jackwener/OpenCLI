/**
 * ImageX cover image uploader.
 *
 * Apply → PUT → Commit, the same flow the creator center's uploader uses:
 * ApplyImageUpload / CommitImageUpload are ImageX OpenAPI calls signed (AWS4,
 * service "imagex") with the upload auth v5 credentials that also sign the
 * video upload, and the image bytes are PUT with the per-object store auth.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { computeAws4Headers } from './vod-upload.js';
import { crc32Hex } from './tos-upload.js';
const IMAGEX_HOST = 'https://imagex.bytedanceapi.com/';
const IMAGEX_TIMEOUT_MS = 30_000;
const SAFE_HOSTNAME_RE = /^[A-Za-z0-9.-]+$/;
/**
 * ImageX service the creator center uploads covers to
 * (`imageConfig.serviceId` in its uploader config).
 */
export const COVER_SERVICE_ID = 'jm8ajry58r';
function formatImagexError(error) {
    if (!error || typeof error !== 'object') {
        return '';
    }
    const rawCode = error.Code ?? error.CodeN;
    const code = (typeof rawCode === 'string' || typeof rawCode === 'number') ? String(rawCode).trim() : '';
    const message = typeof error.Message === 'string' ? error.Message.trim().slice(0, 200) : '';
    if (code && message) {
        return `${code}: ${message}`;
    }
    return code || message;
}
function isValidUploadHost(host) {
    if (typeof host !== 'string' || !SAFE_HOSTNAME_RE.test(host)) {
        return false;
    }
    if (host.startsWith('.') || host.endsWith('.') || host.includes('..') || host.startsWith('-') || host.endsWith('-')) {
        return false;
    }
    return true;
}
function assertHttpsUploadUrl(rawUrl, expectedHost) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        throw new CommandExecutionError('ImageX upload URL is invalid', 'Check ImageX ApplyImageUpload response and upload configuration.');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isValidUploadHost(parsed.hostname)) {
        throw new CommandExecutionError('ImageX upload URL must use https with a valid hostname', 'Check ImageX ApplyImageUpload response and upload configuration.');
    }
    if (expectedHost && parsed.hostname !== expectedHost.toLowerCase()) {
        throw new CommandExecutionError('ImageX upload URL host does not match UploadHost', 'Check ImageX ApplyImageUpload response and upload configuration.');
    }
    return parsed;
}
/**
 * Detect MIME type from file extension.
 * Falls back to image/jpeg for unknown extensions.
 */
function detectContentType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
        case '.png':
            return 'image/png';
        case '.gif':
            return 'image/gif';
        case '.webp':
            return 'image/webp';
        default:
            return 'image/jpeg';
    }
}
async function imagexOpenApi(action, credentials, { serviceId, query = {}, body } = {}) {
    const params = new URLSearchParams({ Action: action, Version: '2018-08-01', ServiceId: serviceId, ...query });
    const url = `${IMAGEX_HOST}?${params.toString()}`;
    const init = body === undefined
        ? { headers: computeAws4Headers(url, credentials, { service: 'imagex' }) }
        : {
            method: 'POST',
            body,
            headers: computeAws4Headers(url, credentials, {
                service: 'imagex',
                method: 'POST',
                body,
                headers: { 'content-type': 'application/json' },
            }),
        };
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(IMAGEX_TIMEOUT_MS) });
    const text = await res.text();
    let payload;
    try {
        payload = JSON.parse(text);
    }
    catch {
        throw new CommandExecutionError(`ImageX ${action} returned a non-JSON response (HTTP ${res.status})`, 'Check ImageX upload service availability and retry.');
    }
    const error = payload?.ResponseMetadata?.Error;
    if (!res.ok || error) {
        const detail = formatImagexError(error);
        const suffix = detail ? ` (${detail})` : '';
        throw new CommandExecutionError(`ImageX ${action} failed: HTTP ${res.status}${suffix}`, 'Check cover upload permissions and image parameters.');
    }
    return payload?.Result ?? {};
}
/**
 * Apply for a cover upload slot.
 *
 * @param credentials - upload auth v5 credentials (see getUploadAuthV5Credentials)
 * @returns upload_url / store_uri / auth for imagexUpload, session_key for commitImageUpload
 */
export async function applyImageUpload(credentials, { serviceId = COVER_SERVICE_ID, fileExtension } = {}) {
    const result = await imagexOpenApi('ApplyImageUpload', credentials, {
        serviceId,
        query: { UploadNum: '1', ...(fileExtension ? { FileExtension: fileExtension } : {}) },
    });
    const address = result.UploadAddress;
    const storeInfo = address?.StoreInfos?.[0];
    const uploadHost = address?.UploadHosts?.[0];
    const missing = [];
    if (!storeInfo?.StoreUri)
        missing.push('StoreUri');
    if (!storeInfo?.Auth)
        missing.push('Auth');
    if (!uploadHost)
        missing.push('UploadHost');
    if (!address?.SessionKey)
        missing.push('SessionKey');
    if (missing.length > 0) {
        throw new CommandExecutionError(`ImageX ApplyImageUpload response is missing upload fields: ${missing.join(', ')}`, 'Check cover upload permissions and ImageX service configuration.');
    }
    if (!isValidUploadHost(uploadHost)) {
        throw new CommandExecutionError('ImageX ApplyImageUpload returned an invalid UploadHost', 'Check ImageX ApplyImageUpload response and upload configuration.');
    }
    const uploadUrl = `https://${uploadHost}/${storeInfo.StoreUri}`;
    assertHttpsUploadUrl(uploadUrl, uploadHost);
    return {
        upload_url: uploadUrl,
        store_uri: storeInfo.StoreUri,
        auth: storeInfo.Auth,
        session_key: address.SessionKey,
    };
}
/**
 * Commit an uploaded cover; returns the image uri and its size for create_v2.
 */
export async function commitImageUpload(credentials, sessionKey, { serviceId = COVER_SERVICE_ID } = {}) {
    const result = await imagexOpenApi('CommitImageUpload', credentials, {
        serviceId,
        body: JSON.stringify({ SessionKey: sessionKey }),
    });
    const item = result.Results?.[0];
    const info = result.PluginResult?.[0] ?? {};
    if (!item?.Uri || item.UriStatus !== 2000) {
        const statusDetail = typeof item?.UriStatus === 'number' ? ` (UriStatus=${item.UriStatus})` : '';
        throw new CommandExecutionError(`ImageX CommitImageUpload did not confirm the cover${statusDetail}`, 'Check cover image format and retry.');
    }
    return {
        uri: item.Uri,
        width: Number(info.ImageWidth) || 0,
        height: Number(info.ImageHeight) || 0,
    };
}
/**
 * Upload a cover image to ByteDance ImageX.
 *
 * @param imagePath - Local file path to the image (JPEG/PNG/etc.)
 * @param uploadInfo - upload_url, store_uri and (from applyImageUpload) the store auth
 * @returns The store_uri (= image_uri for use in create_v2)
 */
export async function imagexUpload(imagePath, uploadInfo) {
    if (!fs.existsSync(imagePath)) {
        throw new CommandExecutionError(`Cover image file not found: ${imagePath}`, 'Ensure the file path is correct and accessible.');
    }
    assertHttpsUploadUrl(uploadInfo?.upload_url);
    const imageBuffer = fs.readFileSync(imagePath);
    const contentType = detectContentType(imagePath);
    const res = await fetch(uploadInfo.upload_url, {
        method: 'PUT',
        headers: {
            'Content-Type': contentType,
            'Content-Length': String(imageBuffer.byteLength),
            ...(uploadInfo.auth ? { Authorization: uploadInfo.auth, 'Content-CRC32': crc32Hex(imageBuffer) } : {}),
        },
        body: imageBuffer,
        signal: AbortSignal.timeout(IMAGEX_TIMEOUT_MS),
    });
    const body = await res.text().catch(() => '');
    let payload = null;
    try {
        payload = body ? JSON.parse(body) : null;
    }
    catch {
        payload = null;
    }
    if (!res.ok) {
        const detail = formatImagexError(payload?.ResponseMetadata?.Error);
        const suffix = detail ? ` (${detail})` : '';
        throw new CommandExecutionError(`ImageX upload failed with status ${res.status}${suffix}`, 'Check that the upload URL is valid and has not expired.');
    }
    // The upload host answers HTTP 200 with an error code in the body (e.g. 4004 for a wrong path).
    const errorCode = (payload?.error?.error_code ? payload.error.error_code : 0)
        || (payload?.error?.code && payload.error.code !== 200 && payload.error.code !== '200' ? payload.error.code : 0)
        || (typeof payload?.code === 'number' && payload.code !== 200 ? payload.code : 0);
    if (errorCode) {
        const detail = formatImagexError(payload?.ResponseMetadata?.Error);
        const suffix = detail ? ` (${detail})` : '';
        throw new CommandExecutionError(`ImageX upload failed with error ${errorCode}${suffix}`, 'Check that the upload URL is valid and has not expired.');
    }
    return uploadInfo.store_uri;
}
