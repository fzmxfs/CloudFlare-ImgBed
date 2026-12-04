/**
 * BatchIndexFinalizeAPI - 完成索引重建，组装所有分块
 * 
 * 实现分块组装逻辑，将所有分块合并为完整索引
 * 更新索引元数据
 * 清理临时分块数据
 */

import { getDatabase, checkDatabaseConfig } from '../../../../utils/databaseAdapter.js';

// CORS 跨域响应头
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

// 索引存储键
const INDEX_KEY = 'manage@index';
const INDEX_META_KEY = 'manage@index@meta';
// D1 单字段限制 2MB，KV 限制 25MB，根据数据库类型动态设置
const INDEX_CHUNK_SIZE_D1 = 500; // D1 数据库分块大小
const INDEX_CHUNK_SIZE_KV = 5000; // KV 存储分块大小

/**
 * 根据数据库类型获取索引分块大小
 * @param {Object} env - 环境变量
 * @returns {number} 分块大小
 */
function getIndexChunkSize(env) {
  const config = checkDatabaseConfig(env);
  return config.usingD1 ? INDEX_CHUNK_SIZE_D1 : INDEX_CHUNK_SIZE_KV;
}

/**
 * 创建 JSON 响应
 * @param {Object} data - 响应数据
 * @param {number} status - HTTP 状态码
 * @returns {Response}
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders,
    },
  });
}

/**
 * 创建错误响应
 * @param {string} message - 错误消息
 * @param {number} status - HTTP 状态码
 * @param {string} details - 详细错误信息（可选）
 * @returns {Response}
 */
function errorResponse(message, status = 400, details = null) {
  const responseData = { success: false, error: message };
  if (details) {
    responseData.details = details;
  }
  return jsonResponse(responseData, status);
}

/**
 * 验证 sessionId 格式
 * 格式: rebuild_{timestamp}_{randomString}
 * @param {string} sessionId - 会话 ID
 * @returns {boolean}
 */
function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return false;
  }
  // 限制长度防止过长的 key
  if (sessionId.length > 100) {
    return false;
  }
  // 只允许字母、数字、下划线和连字符
  const validPattern = /^[a-zA-Z0-9_-]+$/;
  return validPattern.test(sessionId);
}

/**
 * 验证请求体数据结构
 * @param {Object} body - 请求体
 * @returns {{valid: boolean, error?: string}}
 */
function validateRequestBody(body) {
  // 检查必需字段
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object' };
  }

  // 验证 sessionId
  if (!isValidSessionId(body.sessionId)) {
    return { valid: false, error: 'sessionId must be a valid alphanumeric string' };
  }

  // 验证 totalChunks
  if (typeof body.totalChunks !== 'number' || !Number.isInteger(body.totalChunks) || body.totalChunks < 0) {
    return { valid: false, error: 'totalChunks must be a non-negative integer' };
  }

  // 验证 totalFiles
  if (typeof body.totalFiles !== 'number' || !Number.isInteger(body.totalFiles) || body.totalFiles < 0) {
    return { valid: false, error: 'totalFiles must be a non-negative integer' };
  }

  // checksum 是可选的，但如果提供了必须是有效的字符串
  if (body.checksum !== undefined && body.checksum !== null) {
    if (typeof body.checksum !== 'string') {
      return { valid: false, error: 'checksum must be a string if provided' };
    }
  }

  return { valid: true };
}

/**
 * 读取单个分块的小 meta（新格式）。meta 很小，解析不花 CPU。
 * 旧格式没有 meta 键，返回 null，调用方走旧格式兜底解析。
 * @param {Object} db - 数据库实例
 * @param {string} sessionId - 会话 ID
 * @param {number} chunkId - 分块 ID
 * @returns {Promise<Object|null>}
 */
async function readChunkMeta(db, sessionId, chunkId) {
  try {
    const metaStr = await db.get(`chunk_${sessionId}_${chunkId}_meta`);
    if (!metaStr) return null;
    const meta = JSON.parse(metaStr);
    if (!meta || typeof meta.recordCount !== 'number') return null;
    return meta;
  } catch (error) {
    return null;
  }
}

/**
 * 把一个临时分块原样拷贝成索引分块（不经过全量解析/重组）。
 * 新格式：临时分块存的就是索引分块的数组 JSON，直接原样拷贝字符串，
 * 统计信息用 chunk.js 写入的小 meta 汇总，整个 finalize 只解析 34 个小 meta。
 * 旧格式兜底：临时分块是 {chunkId, data, recordCount} 包装，需要解析
 *（只在部署切换期、旧分块尚未清理时才有，解析可能超限但不影响新分块）。
 * @returns {Promise<{recordCount: number, totalSizeMB: number, channelStats: Object}>}
 */
async function copyChunkToIndex(db, sessionId, chunkId) {
  const chunkKey = `chunk_${sessionId}_${chunkId}`;
  const indexKey = `${INDEX_KEY}_${chunkId}`;
  const meta = await readChunkMeta(db, sessionId, chunkId);

  if (meta) {
    const raw = await db.get(chunkKey);
    if (typeof raw !== 'string' || !raw.startsWith('[') || !raw.trimEnd().endsWith(']')) {
      throw new Error(`Chunk ${chunkId} has invalid raw data`);
    }
    await db.put(indexKey, raw);
    return {
      recordCount: meta.recordCount,
      totalSizeMB: meta.totalSizeMB || 0,
      channelStats: meta.channelStats || {},
    };
  }

  // 旧格式兜底
  const wrappedStr = await db.get(chunkKey);
  if (!wrappedStr) {
    throw new Error(`Missing chunk: ${chunkId}`);
  }
  const wrapped = JSON.parse(wrappedStr);
  if (!wrapped || !Array.isArray(wrapped.data)) {
    throw new Error(`Chunk ${chunkId} has invalid data`);
  }
  const data = wrapped.data;
  let totalSizeMB = 0;
  const channelStats = {};
  for (const file of data) {
    const channelName = file.metadata?.ChannelName;
    const fileSize = parseFloat(file.metadata?.FileSize) || 0;
    totalSizeMB += fileSize;
    if (channelName) {
      if (!channelStats[channelName]) channelStats[channelName] = { usedMB: 0, fileCount: 0 };
      channelStats[channelName].usedMB += fileSize;
      channelStats[channelName].fileCount += 1;
    }
  }
  await db.put(indexKey, JSON.stringify(data));
  return { recordCount: data.length, totalSizeMB, channelStats };
}

/**
 * 写索引元数据
 */
async function saveIndexMeta(db, metadata) {
  await db.put(INDEX_META_KEY, JSON.stringify(metadata));
}

/**
 * 清理临时分块数据
 * @param {Object} db - 数据库实例
 * @param {string} sessionId - 会话 ID
 * @param {number} totalChunks - 总分块数
 * @returns {Promise<void>}
 */
async function cleanupChunks(db, sessionId, totalChunks) {
  const deletePromises = [];

  for (let chunkId = 0; chunkId < totalChunks; chunkId++) {
    const chunkKey = `chunk_${sessionId}_${chunkId}`;
    deletePromises.push(
      db.delete(chunkKey).catch(error => {
        console.warn(`Failed to delete chunk ${chunkKey}:`, error);
      })
    );
    deletePromises.push(
      db.delete(chunkKey + '_meta').catch(error => {
        console.warn(`Failed to delete chunk meta ${chunkKey}_meta:`, error);
      })
    );
  }

  await Promise.all(deletePromises);
  console.log(`Cleaned up ${totalChunks} temporary chunks for session ${sessionId}`);
}

/**
 * 清理旧的索引分块（如果新索引分块数量少于旧的）
 * @param {Object} db - 数据库实例
 * @param {number} newChunkCount - 新索引的分块数量
 * @returns {Promise<void>}
 */
async function cleanupOldIndexChunks(db, newChunkCount) {
  try {
    // 读取旧的元数据获取旧的分块数量
    const oldMetaStr = await db.get(INDEX_META_KEY);
    if (!oldMetaStr) {
      return;
    }

    const oldMeta = JSON.parse(oldMetaStr);
    const oldChunkCount = oldMeta.chunkCount || 0;

    // 如果新的分块数量少于旧的，删除多余的分块
    if (newChunkCount < oldChunkCount) {
      const deletePromises = [];
      for (let i = newChunkCount; i < oldChunkCount; i++) {
        const chunkKey = `${INDEX_KEY}_${i}`;
        deletePromises.push(
          db.delete(chunkKey).catch(error => {
            console.warn(`Failed to delete old index chunk ${chunkKey}:`, error);
          })
        );
      }
      await Promise.all(deletePromises);
      console.log(`Cleaned up ${oldChunkCount - newChunkCount} old index chunks`);
    }
  } catch (error) {
    console.warn('Error cleaning up old index chunks:', error);
  }
}

/**
 * 处理 POST 请求 - 完成索引重建
 * 
 * @param {Object} context - Cloudflare Workers 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    // 认证已由 _middleware.js 处理

    // 解析请求体
    let body;
    try {
      body = await request.json();
    } catch (parseError) {
      return errorResponse('Invalid JSON in request body', 400);
    }

    // 验证请求体数据结构
    const validation = validateRequestBody(body);
    if (!validation.valid) {
      return errorResponse('Invalid request body', 400, validation.error);
    }

    const { sessionId, totalChunks, totalFiles } = body;

    // 4. 获取数据库实例
    const db = getDatabase(env);

    // 5. 处理空索引的情况
    if (totalChunks === 0 || totalFiles === 0) {
      const chunkSize = getIndexChunkSize(env);
      const emptyMeta = {
        lastUpdated: Date.now(),
        totalCount: 0,
        totalSizeMB: 0,
        channelStats: {},
        lastOperationId: null,
        chunkCount: 0,
        chunkSize,
      };
      await saveIndexMeta(db, emptyMeta);
      await cleanupOldIndexChunks(db, 0);
      return jsonResponse({
        success: true,
        indexedCount: 0,
        lastUpdated: emptyMeta.lastUpdated,
      });
    }

    // 逐块原样拷贝到索引（不经过全量解析/重组，避免超 CPU 上限）
    const channelStats = {};
    let totalSizeMB = 0;
    let indexedCount = 0;
    const missingChunks = [];
    for (let chunkId = 0; chunkId < totalChunks; chunkId++) {
      try {
        const r = await copyChunkToIndex(db, sessionId, chunkId);
        indexedCount += r.recordCount;
        totalSizeMB += r.totalSizeMB;
        for (const [ch, st] of Object.entries(r.channelStats)) {
          if (!channelStats[ch]) channelStats[ch] = { usedMB: 0, fileCount: 0 };
          channelStats[ch].usedMB += st.usedMB;
          channelStats[ch].fileCount += st.fileCount;
        }
      } catch (error) {
        console.error(`Error copying chunk ${chunkId}:`, error);
        missingChunks.push(chunkId);
      }
    }
    if (missingChunks.length > 0) {
      return errorResponse('Failed to read chunks', 400, `Missing chunks: ${missingChunks.join(', ')}`);
    }
    if (indexedCount !== totalFiles) {
      console.warn(`File count mismatch: expected ${totalFiles}, got ${indexedCount}`);
    }

    // 清理旧的索引分块（在写新元数据之前）
    const chunkSize = getIndexChunkSize(env);
    const newChunkCount = totalChunks; // 临时分块与索引分块一一对应（同为 chunkSize）
    await cleanupOldIndexChunks(db, newChunkCount);

    const metadata = {
      lastUpdated: Date.now(),
      totalCount: indexedCount,
      totalSizeMB: Math.round(totalSizeMB * 100) / 100,
      channelStats,
      lastOperationId: null, // 重建后清除操作 ID
      chunkCount: newChunkCount,
      chunkSize,
    };
    await saveIndexMeta(db, metadata);

    // 清理临时分块数据（含 meta 键），用 waitUntil 异步清理，不阻塞响应
    if (context.waitUntil) {
      context.waitUntil(cleanupChunks(db, sessionId, totalChunks));
    } else {
      await cleanupChunks(db, sessionId, totalChunks);
    }

    return jsonResponse({
      success: true,
      indexedCount,
      lastUpdated: metadata.lastUpdated,
    });

  } catch (error) {
    console.error('Error in BatchIndexFinalizeAPI:', error);
    return errorResponse(`Server error: ${error.message}`, 500);
  }
}

/**
 * 处理 OPTIONS 请求 - CORS 预检
 * 
 * @returns {Response}
 */
export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

/**
 * 默认请求处理器
 * 
 * @param {Object} context - Cloudflare Workers 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'POST') {
    return onRequestPost(context);
  }

  if (request.method === 'OPTIONS') {
    return onRequestOptions();
  }

  return errorResponse('Method not allowed', 405);
}
