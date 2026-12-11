/**
 * 公开文件列表 API
 * 负责按公开浏览配置返回可访问文件和目录列表，并维护列表缓存
 */
import { fetchOthersConfig } from "../../utils/sysConfig";
import {
    readIndex,
    listPublicFilesFromD1,
    PUBLIC_LIST_IMAGE_EXTS,
    PUBLIC_LIST_VIDEO_EXTS,
    PUBLIC_LIST_AUDIO_EXTS
} from '../../utils/indexManager.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

/**
 * 检查目录是否在允许列表中
 * @param {string} dir - 请求的目录
 * @param {string[]} allowedDirs - 允许的目录列表
 * @returns {boolean}
 */
function isAllowedDirectory(dir, allowedDirs) {
    // 如果允许目录列表为空，视为允许所有目录（包括根目录）
    if (!allowedDirs || allowedDirs.length === 0) {
        return true;
    }

    // 标准化目录格式
    const normalizedDir = dir.replace(/^\/+/, '').replace(/\/+$/, '');

    for (const allowed of allowedDirs) {
        const normalizedAllowed = allowed.trim().replace(/^\/+/, '').replace(/\/+$/, '');

        // "*" 或空字符串表示允许所有目录（包括根目录）
        if (normalizedAllowed === '*' || normalizedAllowed === '') {
            return true;
        }

        // 根目录访问：如果请求的是空目录，需要精确匹配
        if (normalizedDir === '' && normalizedAllowed !== '') {
            continue; // 根目录不匹配具体目录名
        }

        // 精确匹配或子目录匹配
        if (normalizedDir === normalizedAllowed ||
            normalizedDir.startsWith(normalizedAllowed + '/')) {
            return true;
        }
    }

    return false;
}

// 文件类型过滤辅助函数（扩展名表见 indexManager.js，与 SQL 路共用一份）
const getFileExt = (name) => (name.split('.').pop() || '').toLowerCase();
const isImageFile = (name) => PUBLIC_LIST_IMAGE_EXTS.includes(getFileExt(name));
const isVideoFile = (name) => PUBLIC_LIST_VIDEO_EXTS.includes(getFileExt(name));
const isAudioFile = (name) => PUBLIC_LIST_AUDIO_EXTS.includes(getFileExt(name));

function filterFilesByType(files, fileType) {
    if (!fileType) return files;
    return files.filter(file => {
        const name = file.id;
        switch (fileType) {
            case 'image': return isImageFile(name);
            case 'video': return isVideoFile(name);
            case 'audio': return isAudioFile(name);
            case 'other': return !isImageFile(name) && !isVideoFile(name) && !isAudioFile(name);
            default: return true;
        }
    });
}

function reduceFileMeta(file) {
    return {
        id: file.id,
        metadata: {
            FileType: file.metadata?.FileType,
            TimeStamp: file.metadata?.TimeStamp,
            FileSize: file.metadata?.FileSize,
        }
    };
}

/**
 * 获取公开浏览文件列表（已过滤+已分页的当页结果）
 * @param {Object} context - 上下文对象
 * @param {URL} url - 请求URL
 * @param {string} dir - 目录
 * @param {boolean} recursive - 是否递归
 * @param {Object} filters - { search, fileType, start, count }
 * @returns {Promise<Object>} { files, directories, totalCount, filteredTotalCount, fromCache }
 * 注意：403 禁用检查在 onRequest 里、在调用本函数之前，所以本函数只在功能启用时运行。
 * SQL 优先：分页/搜索/类型过滤全部下推到 D1，只解析返回的当页行；D1 不可用时
 * 回退旧路（缓存整目录列表 + JS 过滤分页），缓存行为与旧版一致。
 */
async function getPublicFileList(context, url, dir, recursive, filters = {}) {
    const { search = '', fileType = '', start = 0, count = 50 } = filters;

    // SQL 优先
    const sqlResult = await listPublicFilesFromD1(context, {
        directory: dir,
        includeSubdirFiles: recursive,
        search,
        fileType,
        start,
        count,
    });
    if (sqlResult.success) {
        return {
            files: sqlResult.files.map(reduceFileMeta),
            directories: sqlResult.directories,
            totalCount: sqlResult.totalCount,
            filteredTotalCount: sqlResult.filteredTotalCount,
            fromCache: false,
        };
    }

    // 回退：旧路（缓存整目录列表）
    // 构建缓存键（目录格式去掉末尾的/，与清除缓存时的格式一致）
    const cacheDir = dir.replace(/\/$/, '');
    const cacheKey = `${url.origin}/api/publicFileList?dir=${cacheDir}&recursive=${recursive}`;

    // 检查缓存中是否有记录
    const cache = caches.default;
    const cacheRes = await cache.match(cacheKey);
    let data;
    let fromCache = false;
    if (cacheRes) {
        data = JSON.parse(await cacheRes.text());
        fromCache = true;
    } else {
        // 读取文件列表
        const result = await readIndex(context, {
            directory: dir,
            start: 0,
            count: -1,
            includeSubdirFiles: recursive,
            accessStatus: 'normal', // 只返回正常可访问的内容
        });

        if (!result.success) {
            return { files: [], directories: [], totalCount: 0, filteredTotalCount: 0, fromCache: false };
        }

        // 转换文件格式（只保留必要信息）
        data = {
            files: result.files.map(reduceFileMeta),
            directories: result.directories,
            totalCount: result.totalCount,
        };

        // 缓存结果，缓存时间为24小时
        await cache.put(cacheKey, new Response(JSON.stringify(data), {
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=86400",
            }
        }));
    }

    // JS 过滤 + 分页（与旧 handler 逻辑一致）
    let filteredFiles = data.files;
    if (search) {
        filteredFiles = filteredFiles.filter(file => file.id.toLowerCase().includes(search));
    }
    filteredFiles = filterFilesByType(filteredFiles, fileType);
    const filteredTotalCount = filteredFiles.length;
    const pageFiles = filteredFiles.slice(start, start + count);

    return {
        files: pageFiles,
        directories: data.directories,
        totalCount: data.totalCount,
        filteredTotalCount,
        fromCache,
    };
}

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    // OPTIONS 预检请求
    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: corsHeaders
        });
    }

    // 只允许 GET 请求
    if (request.method !== 'GET') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }

    try {
        // 读取配置
        const othersConfig = await fetchOthersConfig(env);
        const publicBrowse = othersConfig.publicBrowse || {};

        // 检查是否启用公开浏览
        if (!publicBrowse.enabled) {
            return new Response(JSON.stringify({ error: 'Public browse is disabled' }), {
                status: 403,
                headers: { 'Content-Type': 'application/json', ...corsHeaders }
            });
        }

        // 解析允许的目录
        const allowedDirStr = publicBrowse.allowedDir || '';
        let allowedDirs = allowedDirStr.split(',').map(d => d.trim()).filter(d => d);

        // 获取请求的目录和搜索参数
        let dir = url.searchParams.get('dir') || '';
        let search = url.searchParams.get('search') || '';
        if (search) {
            search = decodeURIComponent(search).trim().toLowerCase();
        }

        // 获取高级搜索参数
        const recursive = url.searchParams.get('recursive') === 'true';
        const fileType = url.searchParams.get('type') || ''; // image, video, audio, other

        // 检查目录权限
        if (!isAllowedDirectory(dir, allowedDirs)) {
            return new Response(JSON.stringify({ error: 'Directory not allowed' }), {
                status: 403,
                headers: { 'Content-Type': 'application/json', ...corsHeaders }
            });
        }

        // 处理目录格式
        if (dir) {
            // 路径安全处理：防止路径穿越
            dir = dir.replace(/\.\./g, '_').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
        }
        if (dir.startsWith('/')) {
            dir = dir.substring(1);
        }
        if (dir && !dir.endsWith('/')) {
            dir += '/';
        }

        // 解析分页参数
        const start = parseInt(url.searchParams.get('start'), 10) || 0;
        const count = parseInt(url.searchParams.get('count'), 10) || 50;

        // 获取文件列表（SQL 优先，分页/搜索/类型过滤已在查询里做完）
        const cachedData = await getPublicFileList(context, url, dir, recursive, { search, fileType, start, count });

        // 过滤子目录，只返回允许的目录
        const filteredDirectories = cachedData.directories.filter(subDir => {
            return isAllowedDirectory(subDir, allowedDirs);
        });

        // 转换文件格式
        const safeFiles = cachedData.files.map(file => ({
            name: file.id,
            metadata: file.metadata
        }));

        return new Response(JSON.stringify({
            files: safeFiles,
            directories: filteredDirectories,
            totalCount: (search || fileType) ? cachedData.filteredTotalCount : cachedData.totalCount,
            returnedCount: safeFiles.length,
            allowedDirs: allowedDirs, // 返回允许的目录列表供前端使用
            fromCache: cachedData.fromCache,
        }), {
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });

    } catch (error) {
        console.error('Error in public list API:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }
}
