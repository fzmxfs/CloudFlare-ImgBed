/* 索引管理器 */

/**
 * 文件索引结构（分块存储）：
 * 
 * 索引元数据：
 * - key: manage@index@meta
 * - value: JSON.stringify(metadata)
 * - metadata: {
 *     lastUpdated: 1640995200000,
 *     totalCount: 1000,
 *     lastOperationId: "operation_timestamp_uuid",
 *     chunkCount: 3,
 *     chunkSize: 10000
 *   }
 * 
 * 索引分块：
 * - key: manage@index_${chunkId} (例如: manage@index_0, manage@index_1, ...)
 * - value: JSON.stringify(filesChunk)
 * - filesChunk: [
 *     {
 *       id: "file_unique_id",
 *       metadata: {}
 *     },
 *     ...
 *   ]
 * 
 * 原子操作结构（保持不变）：
 * - key: manage@index@operation_${timestamp}_${uuid}
 * - value: JSON.stringify(operation)
 * - operation: {
 *     type: "add" | "remove" | "move" | "batch_add" | "batch_remove" | "batch_move",
 *     timestamp: 1640995200000,
 *     data: {
 *       // 根据操作类型包含不同的数据
 *     }
 *   }
 */

import { getDatabase, checkDatabaseConfig } from './databaseAdapter.js';
import { getFileTypeCategory, FILE_TYPES_BY_EXTENSION } from './mimeTypes.js';

const INDEX_KEY = 'manage@index';
const INDEX_META_KEY = 'manage@index@meta'; // 索引元数据键
const OPERATION_KEY_PREFIX = 'manage@index@operation_';
// D1 单字段限制 2MB，KV 限制 25MB，根据数据库类型动态设置
const INDEX_CHUNK_SIZE_D1 = 500; // D1 数据库分块大小
const INDEX_CHUNK_SIZE_KV = 5000; // KV 存储分块大小
const KV_LIST_LIMIT = 1000; // 数据库列出批量大小
const BATCH_SIZE = 10; // 批量处理大小

/**
 * 根据数据库类型获取索引分块大小
 * @param {Object} env - 环境变量
 * @returns {number} 分块大小
 */
export function getIndexChunkSize(env) {
    const config = checkDatabaseConfig(env);
    return config.usingD1 ? INDEX_CHUNK_SIZE_D1 : INDEX_CHUNK_SIZE_KV;
}

/**
 * 添加文件到索引
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} fileId - 文件 ID
 * @param {Object} metadata - 文件元数据
 */
export async function addFileToIndex(context, fileId, metadata = null) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        if (metadata === null) {
            // 如果未传入metadata，尝试从数据库中获取
            const fileData = await db.getWithMetadata(fileId);
            metadata = fileData.metadata || {};
        }

        // 记录原子操作
        const operationId = await recordOperation(context, 'add', {
            fileId,
            metadata
        });

        console.log(`File ${fileId} add operation recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording add file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量添加文件到索引
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {Array} files - 文件数组，每个元素包含 { fileId, metadata }
 * @param {Object} options - 选项
 * @param {boolean} options.skipExisting - 是否跳过已存在的文件，默认为 false（更新已存在的文件）
 * @returns {Object} 返回操作结果 { operationId, totalProcessed }
 */
export async function batchAddFilesToIndex(context, files, options = {}) {
    try {
        const { env } = context;
        const { skipExisting = false } = options;
        const db = getDatabase(env);

        // 处理每个文件的metadata
        const processedFiles = [];
        for (const fileItem of files) {
            const { fileId, metadata } = fileItem;
            let finalMetadata = metadata;

            // 如果没有提供metadata，尝试从数据库中获取
            if (!finalMetadata) {
                try {
                    const fileData = await db.getWithMetadata(fileId);
                    finalMetadata = fileData.metadata || {};
                } catch (error) {
                    console.warn(`Failed to get metadata for file ${fileId}:`, error);
                    finalMetadata = {};
                }
            }

            processedFiles.push({
                fileId,
                metadata: finalMetadata
            });
        }

        // 记录批量添加操作
        const operationId = await recordOperation(context, 'batch_add', {
            files: processedFiles,
            options: { skipExisting }
        });

        console.log(`Batch add operation recorded with ID: ${operationId}, ${files.length} files`);
        return {
            success: true,
            operationId,
            totalProcessed: files.length
        };
    } catch (error) {
        console.error('Error recording batch add files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 从索引中删除文件
 * @param {Object} context - 上下文对象
 * @param {string} fileId - 文件 ID
 */
export async function removeFileFromIndex(context, fileId) {
    try {
        // 记录删除操作
        const operationId = await recordOperation(context, 'remove', {
            fileId
        });

        console.log(`File ${fileId} remove operation recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording remove file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量删除文件
 * @param {Object} context - 上下文对象
 * @param {Array} fileIds - 文件 ID 数组
 */
export async function batchRemoveFilesFromIndex(context, fileIds) {
    try {
        // 记录批量删除操作
        const operationId = await recordOperation(context, 'batch_remove', {
            fileIds
        });

        console.log(`Batch remove operation recorded with ID: ${operationId}, ${fileIds.length} files`);
        return {
            success: true,
            operationId,
            totalProcessed: fileIds.length
        };
    } catch (error) {
        console.error('Error recording batch remove files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 移动文件（修改文件ID）
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} originalFileId - 原文件 ID
 * @param {string} newFileId - 新文件 ID
 * @param {Object} newMetadata - 新的元数据，如果为null则获取原文件的metadata
 * @returns {Object} 返回操作结果 { success, operationId?, error? }
 */
export async function moveFileInIndex(context, originalFileId, newFileId, newMetadata = null) {
    try {
        const { env } = context;
        const db = getDatabase(env);

        // 确定最终的metadata
        let finalMetadata = newMetadata;
        if (finalMetadata === null) {
            // 如果没有提供新metadata，尝试从数据库中获取
            try {
                const fileData = await db.getWithMetadata(newFileId);
                finalMetadata = fileData.metadata || {};
            } catch (error) {
                console.warn(`Failed to get metadata for new file ${newFileId}:`, error);
                finalMetadata = {};
            }
        }

        // 记录移动操作
        const operationId = await recordOperation(context, 'move', {
            originalFileId,
            newFileId,
            metadata: finalMetadata
        });

        console.log(`File move operation from ${originalFileId} to ${newFileId} recorded with ID: ${operationId}`);
        return { success: true, operationId };
    } catch (error) {
        console.error('Error recording move file operation:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 批量移动文件
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {Array} moveOperations - 移动操作数组，每个元素包含 { originalFileId, newFileId, metadata? }
 * @returns {Object} 返回操作结果 { operationId, totalProcessed }
 */
export async function batchMoveFilesInIndex(context, moveOperations) {
    try {
        const { env } = context;
        const db = getDatabase(env);

        // 处理每个移动操作的metadata
        const processedOperations = [];
        for (const operation of moveOperations) {
            const { originalFileId, newFileId, metadata } = operation;

            // 确定最终的metadata
            let finalMetadata = metadata;
            if (finalMetadata === null || finalMetadata === undefined) {
                // 如果没有提供新metadata，尝试从数据库中获取
                try {
                    const fileData = await db.getWithMetadata(newFileId);
                    finalMetadata = fileData.metadata || {};
                } catch (error) {
                    console.warn(`Failed to get metadata for new file ${newFileId}:`, error);
                    finalMetadata = {};
                }
            }

            processedOperations.push({
                originalFileId,
                newFileId,
                metadata: finalMetadata
            });
        }

        // 记录批量移动操作
        const operationId = await recordOperation(context, 'batch_move', {
            operations: processedOperations
        });

        console.log(`Batch move operation recorded with ID: ${operationId}, ${moveOperations.length} operations`);
        return {
            success: true,
            operationId,
            totalProcessed: moveOperations.length
        };
    } catch (error) {
        console.error('Error recording batch move files operation:', error);
        return {
            success: false,
            error: error.message,
            totalProcessed: 0
        };
    }
}

/**
 * 合并所有挂起的操作到索引中
 * @param {Object} context - 上下文对象
 * @param {Object} options - 选项
 * @param {boolean} options.cleanupAfterMerge - 合并后是否清理操作记录，默认为 true
 * @returns {Object} 合并结果
 */
export async function mergeOperationsToIndex(context, options = {}) {
    const { request } = context;
    const { cleanupAfterMerge = true } = options;
    
    try {
        console.log('Starting operations merge...');
        
        // 获取当前索引
        const currentIndex = await getIndex(context);
        if (currentIndex.success === false) {
            console.error('Failed to get current index for merge');
            return {
                success: false,
                error: 'Failed to get current index'
            };
        }

        // 获取所有待处理的操作
        const operationsResult = await getAllPendingOperations(context, currentIndex.lastOperationId);

        const operations = operationsResult.operations;
        const isALLOperations = operationsResult.isAll;

        if (operations.length === 0) {
            console.log('No pending operations to merge');
            return {
                success: true,
                index: currentIndex,
                processedOperations: 0,
                message: 'No pending operations'
            };
        }

        console.log(`Found ${operations.length} pending operations to merge. Is all operations: ${isALLOperations}, if there are remaining operations they will be processed in the next merge.`);

        // 按时间戳排序操作，确保按正确顺序应用
        operations.sort((a, b) => a.timestamp - b.timestamp);

        const workingIndex = currentIndex;
        let operationsProcessed = 0;
        let addedCount = 0;
        let removedCount = 0;
        let movedCount = 0;
        let updatedCount = 0;
        const processedOperationIds = [];

        // 应用每个操作
        for (const operation of operations) {
            try {
                switch (operation.type) {
                    case 'add':
                        const addResult = applyAddOperation(workingIndex, operation.data);
                        if (addResult.added) addedCount++;
                        if (addResult.updated) updatedCount++;
                        break;
                        
                    case 'remove':
                        if (applyRemoveOperation(workingIndex, operation.data)) {
                            removedCount++;
                        }
                        break;
                        
                    case 'move':
                        if (applyMoveOperation(workingIndex, operation.data)) {
                            movedCount++;
                        }
                        break;
                        
                    case 'batch_add':
                        const batchAddResult = applyBatchAddOperation(workingIndex, operation.data);
                        addedCount += batchAddResult.addedCount;
                        updatedCount += batchAddResult.updatedCount;
                        break;
                        
                    case 'batch_remove':
                        removedCount += applyBatchRemoveOperation(workingIndex, operation.data);
                        break;
                        
                    case 'batch_move':
                        movedCount += applyBatchMoveOperation(workingIndex, operation.data);
                        break;
                        
                    default:
                        console.warn(`Unknown operation type: ${operation.type}`);
                        continue;
                }
                
                operationsProcessed++;
                processedOperationIds.push(operation.id);

                // 增加协作点
                if (operationsProcessed % 3 === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
                
            } catch (error) {
                console.error(`Error applying operation ${operation.id}:`, error);
            }
        }

        // 如果有任何修改，保存索引
        if (operationsProcessed > 0) {
            workingIndex.lastUpdated = Date.now();
            workingIndex.totalCount = workingIndex.files.length;
            
            // 记录最后处理的操作ID
            if (processedOperationIds.length > 0) {
                workingIndex.lastOperationId = processedOperationIds[processedOperationIds.length - 1];
            }

            // 保存更新后的索引（使用分块格式）
            const saveSuccess = await saveChunkedIndex(context, workingIndex);
            if (!saveSuccess) {
                console.error('Failed to save chunked index');
                return {
                    success: false,
                    error: 'Failed to save index'
                };
            }

            console.log(`Index updated: ${addedCount} added, ${updatedCount} updated, ${removedCount} removed, ${movedCount} moved`);
        }

        // 清理已处理的操作记录
        if (cleanupAfterMerge && processedOperationIds.length > 0) {
            await cleanupOperations(context, processedOperationIds);
        }

        // 如果未处理完所有操作，调用 merge-operations API 递归处理
        if (!isALLOperations) {
            console.log('There are remaining operations, will process them in subsequent calls.');

            const headers = new Headers(request.headers);
            const originUrl = new URL(request.url);
            const mergeUrl = `${originUrl.protocol}//${originUrl.host}/api/manage/list?action=merge-operations`;

            await fetch(mergeUrl, { method: 'GET', headers });

            return {
                success: false,
                error: 'There are remaining operations, will process them in subsequent calls.'
            };
        }

        const result = {
            success: true,
            processedOperations: operationsProcessed,
            addedCount,
            updatedCount,
            removedCount,
            movedCount,
            totalFiles: workingIndex.totalCount
        };

        console.log('Operations merge completed:', result);
        return { ...result, index: workingIndex };

    } catch (error) {
        console.error('Error merging operations:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

// 管理端在索引尚未就绪时按目录读取文件记录，沿用索引查询的筛选和分页规则。
async function loadDirectoryRecords(env, prefix) {
    const db = getDatabase(env);
    const files = [];
    let cursor;
    do {
        const page = await db.list({ prefix, cursor, limit: KV_LIST_LIMIT });
        if ((page.list_complete === false && !page.cursor) || (page.cursor && page.cursor === cursor)) {
            throw new Error('Incomplete file listing');
        }
        for (const { name, metadata } of page.keys) {
            if (name.startsWith('manage@') || name.startsWith('chunk_') || !metadata?.TimeStamp) {
                continue;
            }
            files.push({ id: name, metadata });
        }
        cursor = page.cursor;
    } while (cursor);
    return files;
}

/**
 * 读取文件索引，支持搜索和分页
 * @param {Object} context - 上下文对象
 * @param {Object} options - 查询选项
 * @param {string} options.search - 搜索关键字
 * @param {string} options.directory - 目录过滤
 * @param {number} options.start - 起始位置
 * @param {number} options.count - 返回数量，-1 表示返回所有
 * @param {Array<string>|string} options.channel - 渠道过滤（支持数组多选）
 * @param {Array<string>|string} options.listType - 列表类型过滤（支持数组多选）
 * @param {Array<string>|string} options.accessStatus - 访问状态筛选（支持数组多选）：'normal'=正常, 'blocked'=已屏蔽
 * @param {Array<string>|string} options.label - 审查结果筛选（支持数组多选）
 * @param {Array<string>|string} options.fileType - 文件类型筛选（支持数组多选）
 * @param {Array<string>|string} options.channelName - 渠道名称筛选（支持数组多选）
 * @param {Array<string>} options.includeTags - 必须包含的标签数组
 * @param {Array<string>} options.excludeTags - 必须排除的标签数组
 * @param {boolean} options.countOnly - 仅返回总数
 * @param {boolean} options.fallbackToDatabase - 索引不可用时直接读取文件记录
 * @param {boolean} options.includeSubdirFiles - 是否包含子目录下的文件
 */
export async function readIndex(context, options = {}) {
    try {
        const {
            search = '',
            directory = '',
            start = 0,
            count = 50,
            channel = [],
            listType = [],
            accessStatus = [],
            label = [],
            fileType = [],
            channelName = [],
            includeTags = [],
            excludeTags = [],
            countOnly = false,
            includeSubdirFiles = false
        } = options;

        // 将参数统一转换为数组形式
        const channelArr = Array.isArray(channel) ? channel : (channel ? [channel] : []);
        const listTypeArr = Array.isArray(listType) ? listType : (listType ? [listType] : []);
        const accessStatusArr = Array.isArray(accessStatus) ? accessStatus : (accessStatus ? [accessStatus] : []);
        const labelArr = Array.isArray(label) ? label : (label ? [label] : []);
        const fileTypeArr = Array.isArray(fileType) ? fileType : (fileType ? [fileType] : []);
        const channelNameArr = Array.isArray(channelName) ? channelName : (channelName ? [channelName] : []);

        // 处理目录满足无头有尾的格式，根目录为空
        const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';

        // 注意：这里不再自动合并挂起的操作。合并要全量加载并重写整个索引
        // （16k 文件时 JSON 解析就要 30ms+），远超免费版 10ms CPU 上限，
        // 放在每次读列表里会让所有列表请求都超限。合并只走显式操作
        //（管理端 merge-operations / 重建索引），读列表直接用现有索引；
        // 索引不可用且允许时，回退到直接读取文件记录。
        const index = await getIndex(context);
        const indexed = !!index?.success;
        let filteredFiles;
        if (indexed) {
            filteredFiles = index.files;
        } else if (options.fallbackToDatabase) {
            filteredFiles = await loadDirectoryRecords(context.env, dirPrefix);
        } else {
            throw new Error('Failed to get index');
        }
        const indexLastUpdated = indexed ? index.lastUpdated : Date.now();

        // 目录过滤
        if (directory) {
            const normalizedDir = directory.endsWith('/') ? directory : directory + '/';
            filteredFiles = filteredFiles.filter(file => {
                const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
                return fileDir.startsWith(normalizedDir) || file.metadata.Directory === directory;
            });
        }

        // 渠道过滤（支持多选，OR 逻辑）
        if (channelArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => 
                channelArr.some(ch => file.metadata.Channel?.toLowerCase() === ch.toLowerCase())
            );
        }

        // 列表类型过滤（黑白名单，支持多选，OR 逻辑）
        // White=白名单, Block=黑名单, None=未设置
        if (listTypeArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                const fileListType = file.metadata.ListType;
                return listTypeArr.some(lt => {
                    if (lt === 'None') {
                        // 未设置：ListType 为空、undefined、null 或字符串 'None'
                        return !fileListType || fileListType === '' || fileListType === 'None';
                    }
                    return fileListType === lt;
                });
            });
        }

        // 访问状态筛选（综合判断 ListType 和 Label，支持多选，OR 逻辑）
        // 'normal' = 正常：非已屏蔽状态
        // 'blocked' = 已屏蔽：ListType === 'Block' || (Label === 'adult' && ListType !== 'White')
        // 注意：白名单优先，即使 Label 是 adult，只要 ListType 是 White 就是正常
        if (accessStatusArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                const fileListType = file.metadata.ListType;
                const fileLabel = file.metadata.Label;
                const isBlocked = fileListType === 'Block' || (fileLabel === 'adult' && fileListType !== 'White');

                return accessStatusArr.some(status => {
                    if (status === 'normal') {
                        return !isBlocked;
                    } else if (status === 'blocked') {
                        return isBlocked;
                    }
                    return false;
                });
            });
        }

        // 审查结果筛选 (label)（支持多选，OR 逻辑）
        // 'normal' 匹配 Label 为 'everyone', 'None', '', null, undefined
        // 'teen' 匹配 Label 为 'teen'
        // 'adult' 匹配 Label 为 'adult'
        if (labelArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                const fileLabel = file.metadata.Label;
                return labelArr.some(lbl => {
                    if (lbl === 'normal') {
                        return !fileLabel || fileLabel === '' || fileLabel === 'None' || fileLabel === 'everyone';
                    } else if (lbl === 'teen') {
                        return fileLabel === 'teen';
                    } else if (lbl === 'adult') {
                        return fileLabel === 'adult';
                    }
                    return false;
                });
            });
        }

        // 文件类型筛选 (fileType)（支持多选，OR 逻辑）
        // 'image' 匹配 FileType 以 'image/' 开头
        // 'video' 匹配 FileType 以 'video/' 开头
        // 'audio' 匹配 FileType 以 'audio/' 开头
        // 'other' 匹配不属于以上三类的文件
        if (fileTypeArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                return fileTypeArr.includes(getFileTypeCategory(file.metadata.FileType));
            });
        }

        // 渠道名称筛选 (channelName)（支持多选，OR 逻辑）
        // 支持 "type:name" 格式（如 "TelegramNew:default"）或单独的名称
        if (channelNameArr.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                const fileChannel = file.metadata.Channel;
                const fileChannelName = file.metadata.ChannelName;

                return channelNameArr.some(filterValue => {
                    // 检查是否是 "type:name" 格式
                    if (filterValue.includes(':')) {
                        const [type, name] = filterValue.split(':', 2);
                        // 同时匹配渠道类型和名称（大小写敏感）
                        return fileChannel === type && fileChannelName === name;
                    } else {
                        // 只匹配名称（向后兼容）
                        return fileChannelName === filterValue;
                    }
                });
            });
        }

        // 标签过滤（独立于搜索关键字）
        if (includeTags.length > 0 || excludeTags.length > 0) {
            filteredFiles = filteredFiles.filter(file => {
                const fileTags = (file.metadata.Tags || []).map(t => t.toLowerCase());

                // 检查必须包含的标签
                if (includeTags.length > 0) {
                    const hasAllIncludeTags = includeTags.every(tag => 
                        fileTags.includes(tag.toLowerCase())
                    );
                    if (!hasAllIncludeTags) {
                        return false;
                    }
                }

                // 检查必须排除的标签
                if (excludeTags.length > 0) {
                    const hasAnyExcludeTag = excludeTags.some(tag => 
                        fileTags.includes(tag.toLowerCase())
                    );
                    if (hasAnyExcludeTag) {
                        return false;
                    }
                }

                return true;
            });
        }

        // 搜索过滤（仅关键字）
        if (search) {
            const searchLower = search.toLowerCase();
            filteredFiles = filteredFiles.filter(file => {
                const matchesKeyword =
                    file.metadata.FileName?.toLowerCase().includes(searchLower) ||
                    file.id.toLowerCase().includes(searchLower);
                return matchesKeyword;
            });
        }

        // 如果只需要总数
        if (countOnly) {
            return {
                success: true,
                totalCount: filteredFiles.length,
                indexLastUpdated
            };
        }

        if (!indexed) {
            filteredFiles.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);
        }

        // 分页处理
        const totalCount = filteredFiles.length;

        let resultFiles = filteredFiles;

        // 计算当前目录下的直接文件（不包含子目录文件）
        const directFiles = filteredFiles.filter(file => {
            const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
            return fileDir === dirPrefix;
        });
        const directFileCount = directFiles.length;

        // 如果不包含子目录文件，获取当前目录下的直接文件
        if (!includeSubdirFiles) {
            resultFiles = directFiles;
        }

        if (count !== -1) {
            const startIndex = Math.max(0, start);
            const endIndex = startIndex + Math.max(1, count);
            resultFiles = resultFiles.slice(startIndex, endIndex);
        }

        // 提取目录信息
        const directories = new Set();
        filteredFiles.forEach(file => {
            const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
            if (fileDir && fileDir.startsWith(dirPrefix)) {
                const relativePath = fileDir.substring(dirPrefix.length);
                const firstSlashIndex = relativePath.indexOf('/');
                if (firstSlashIndex !== -1) {
                    const subDir = dirPrefix + relativePath.substring(0, firstSlashIndex);
                    directories.add(subDir);
                }
            }
        });

        // 直接子文件夹数目
        const directFolderCount = directories.size;

        return {
            files: resultFiles,
            directories: Array.from(directories),
            totalCount: totalCount,
            directFileCount: directFileCount,
            directFolderCount: directFolderCount,
            indexLastUpdated,
            isIndexedResponse: indexed,
            returnedCount: resultFiles.length,
            success: true
        };

    } catch (error) {
        console.error('Error reading index:', error);
        return {
            files: [],
            directories: [],
            totalCount: 0,
            indexLastUpdated: Date.now(),
            returnedCount: 0,
            success: false,
        };
    }
}

/**
 * 直接用 D1 SQL 查询文件列表（绕开全量索引解析）。
 * 背景：免费版 CPU 只有 10ms，索引到 16k 文件时光 JSON.parse 就要 30ms+，
 * readIndex 每次还要解析两次（合并一次、取数一次），列表请求必超限。
 * files 表有 timestamp/directory/channel 等提取列和索引，SQL 分页只解析返回的 50 行。
 * 语义与 readIndex 对齐：只含 TimeStamp 的文件、按 TimeStamp 倒序、id 升序作并列决胜；
 * totalCount 是目录前缀下的递归计数，directFileCount 是当前目录的直接文件数。
 * 仅 D1 可用；非 D1 返回 success:false，调用方回退到 readIndex。
 */
export async function listFilesFromD1(context, options = {}) {
    const { env } = context;
    const db = getDatabase(env);
    if (!db || typeof db.queryAll !== 'function') {
        return { success: false, error: 'D1 not available' };
    }

    try {
        const {
            search = '', directory = '', start = 0, count = 50,
            channel = [], listType = [], accessStatus = [], label = [],
            fileType = [], channelName = [], includeTags = [], excludeTags = [],
            countOnly = false, includeSubdirFiles = false
        } = options;
        const toArr = v => Array.isArray(v) ? v : (v ? [v] : []);
        const channelArr = toArr(channel), listTypeArr = toArr(listType),
            accessStatusArr = toArr(accessStatus), labelArr = toArr(label),
            fileTypeArr = toArr(fileType), channelNameArr = toArr(channelName),
            includeTagsArr = toArr(includeTags), excludeTagsArr = toArr(excludeTags);
        const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';
        const escLike = s => String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');

        // 非目录过滤条件（按加入顺序绑定参数）
        const whereParts = ["timestamp IS NOT NULL"];
        const params = [];
        const addOr = (clauses, vals) => {
            if (clauses.length === 0) return;
            whereParts.push(clauses.length === 1 ? clauses[0] : '(' + clauses.join(' OR ') + ')');
            params.push(...vals);
        };

        if (channelArr.length > 0) {
            addOr(channelArr.map(() => "LOWER(channel) = LOWER(?)"), channelArr);
        }
        if (listTypeArr.length > 0) {
            const cs = [], vs = [];
            for (const lt of listTypeArr) {
                if (lt === 'None') cs.push("(list_type IS NULL OR list_type = '' OR list_type = 'None')");
                else { cs.push("list_type = ?"); vs.push(lt); }
            }
            addOr(cs, vs);
        }
        if (accessStatusArr.length > 0) {
            const blocked = "(list_type = 'Block' OR (label = 'adult' AND (list_type IS NULL OR list_type != 'White')))";
            // “正常”不能写成 NOT (blocked)：SQL 三值逻辑下 list_type/label 为 NULL 的行
            // 会让整个表达式为 NULL 而被排除。直接写正常的正向条件。
            const normal = `(list_type IS NULL OR list_type != 'Block') AND (label IS NULL OR label != 'adult' OR list_type = 'White')`;
            const cs = accessStatusArr.map(s => s === 'blocked' ? blocked : (s === 'normal' ? normal : null)).filter(Boolean);
            addOr(cs, []);
        }
        if (labelArr.length > 0) {
            const cs = [], vs = [];
            for (const lb of labelArr) {
                if (lb === 'normal') cs.push("(label IS NULL OR label = '' OR label = 'None' OR label = 'everyone')");
                else { cs.push("label = ?"); vs.push(lb); }
            }
            addOr(cs, vs);
        }
        if (fileTypeArr.length > 0) {
            const cs = [], vs = [];
            for (const ft of fileTypeArr) {
                if (ft === 'other') cs.push("(file_type IS NULL OR NOT (LOWER(file_type) LIKE 'image/%' OR LOWER(file_type) LIKE 'video/%' OR LOWER(file_type) LIKE 'audio/%'))");
                else { cs.push("LOWER(file_type) LIKE ?"); vs.push(ft + '/%'); }
            }
            addOr(cs, vs);
        }
        if (channelNameArr.length > 0) {
            const cs = [], vs = [];
            for (const cn of channelNameArr) {
                if (cn.includes(':')) {
                    const [t, n] = cn.split(':', 2);
                    cs.push("(channel = ? AND channel_name = ?)"); vs.push(t, n);
                } else { cs.push("channel_name = ?"); vs.push(cn); }
            }
            addOr(cs, vs);
        }
        for (const tag of includeTagsArr) {
            whereParts.push("EXISTS (SELECT 1 FROM json_each(json_extract(metadata, '$.Tags')) WHERE LOWER(value) = LOWER(?))");
            params.push(tag);
        }
        for (const tag of excludeTagsArr) {
            whereParts.push("NOT EXISTS (SELECT 1 FROM json_each(json_extract(metadata, '$.Tags')) WHERE LOWER(value) = LOWER(?))");
            params.push(tag);
        }
        if (search) {
            const like = '%' + escLike(search.toLowerCase()) + '%';
            whereParts.push("(LOWER(file_name) LIKE ? ESCAPE '\\' OR LOWER(id) LIKE ? ESCAPE '\\')");
            params.push(like, like);
        }

        const baseSql = whereParts.join(' AND ');
        // 主集：目录前缀匹配（含子目录）；根目录不过滤。对应 readIndex 的 filteredFiles。
        const mainDir = dirPrefix === '' ? null : { clause: "directory LIKE ? ESCAPE '\\'", vals: [escLike(dirPrefix) + '%'] };
        const whereMain = mainDir ? baseSql + ' AND ' + mainDir.clause : baseSql;
        const paramsMain = mainDir ? [...params, ...mainDir.vals] : params;
        // 直接文件：Directory 恰好等于当前目录（根目录的 directory 列是 NULL）。
        const directDir = dirPrefix === '' ? { clause: "directory IS NULL", vals: [] } : { clause: "directory = ?", vals: [dirPrefix] };
        const whereDirect = baseSql + ' AND ' + directDir.clause;
        const paramsDirect = [...params, ...directDir.vals];

        let indexLastUpdated = Date.now();
        try {
            const metaStr = await db.get(INDEX_META_KEY);
            if (metaStr) indexLastUpdated = JSON.parse(metaStr).lastUpdated || indexLastUpdated;
        } catch (e) { /* 用 Date.now() 兜底 */ }

        const totalRow = await db.queryFirst(`SELECT COUNT(*) AS c FROM files WHERE ${whereMain}`, paramsMain);
        const totalCount = Number(totalRow?.c || 0);

        if (countOnly) {
            return { totalCount, indexLastUpdated, success: true };
        }

        // 分页：不含子目录时只取直接文件；含子目录时取主集
        const pageWhere = includeSubdirFiles ? whereMain : whereDirect;
        const pageParams = includeSubdirFiles ? paramsMain : paramsDirect;
        const startIndex = Math.max(0, start);
        let pageRows;
        if (count === -1) {
            pageRows = await db.queryAll(
                `SELECT id, metadata FROM files WHERE ${pageWhere} ORDER BY timestamp DESC, id ASC`, pageParams);
        } else {
            pageRows = await db.queryAll(
                `SELECT id, metadata FROM files WHERE ${pageWhere} ORDER BY timestamp DESC, id ASC LIMIT ? OFFSET ?`,
                [...pageParams, Math.max(1, count), startIndex]);
        }
        const files = pageRows.map(row => ({ id: row.id, metadata: JSON.parse(row.metadata || '{}') }));

        const directRow = await db.queryFirst(`SELECT COUNT(*) AS c FROM files WHERE ${whereDirect}`, paramsDirect);
        const directFileCount = Number(directRow?.c || 0);

        // 直接子目录：主集里 Directory 在当前目录之下且不等于当前目录的去重值，取第一级
        const dirsClause = dirPrefix === ''
            ? "directory IS NOT NULL"
            : "directory LIKE ? ESCAPE '\\' AND directory != ?";
        const dirsVals = dirPrefix === '' ? [] : [escLike(dirPrefix) + '%', dirPrefix];
        const dirRows = await db.queryAll(
            `SELECT DISTINCT directory AS d FROM files WHERE ${baseSql} AND ${dirsClause}`,
            [...params, ...dirsVals]);
        const directories = new Set();
        for (const r of dirRows) {
            const d = r.d;
            if (!d || !d.startsWith(dirPrefix)) continue;
            const rel = d.substring(dirPrefix.length);
            const i = rel.indexOf('/');
            if (i !== -1) directories.add(dirPrefix + rel.substring(0, i));
        }

        return {
            files,
            directories: Array.from(directories),
            totalCount,
            directFileCount,
            directFolderCount: directories.size,
            indexLastUpdated,
            returnedCount: files.length,
            success: true
        };
    } catch (error) {
        console.error('Error listing files from D1:', error);
        return {
            files: [],
            directories: [],
            totalCount: 0,
            indexLastUpdated: Date.now(),
            returnedCount: 0,
            success: false,
            error: error.message
        };
    }
}

/**
 * 直接用 D1 SQL 按 IP 分组统计（供管理后台自定义配置列表用，避免全量解析索引）。
 * 仅 D1 可用；非 D1 返回 success:false，调用方回退到 readIndex。
 * 语义与旧 dealByIP 一致：跳过无 UploadIP 的行；address 取该 IP 的
 * upload_address（同 IP 正常只有一种归属地），无则 '未知'；按 count 倒序。
 */
export async function listIpGroupsFromD1(context) {
    try {
        const { env } = context;
        const db = getDatabase(env);
        if (!db || typeof db.queryAll !== 'function') {
            return { success: false, error: 'D1 not available' };
        }
        const rows = await db.queryAll(
            `SELECT upload_ip AS ip, MAX(upload_address) AS address, COUNT(*) AS c ` +
            `FROM files WHERE upload_ip IS NOT NULL AND upload_ip != '' ` +
            `GROUP BY upload_ip ORDER BY c DESC, ip ASC`);
        const groups = rows.map(row => ({
            ip: row.ip,
            address: row.address || '未知',
            count: Number(row.c || 0),
        }));
        return { groups, success: true };
    } catch (error) {
        console.error('Error listing IP groups from D1:', error);
        return { groups: [], success: false, error: error.message };
    }
}

/**
 * 直接用 D1 SQL 取某 IP 的文件页（供管理后台自定义配置 files 接口用，避免全量解析索引）。
 * 排序与 listFilesFromD1 一致：timestamp 倒序、id 正序；只返回该页的 id + metadata，
 * total 为该 IP 的文件总数。D1 不可用时返回 success:false，调用方回退到 readIndex。
 */
export async function listFilesByIpFromD1(context, options = {}) {
    const { ip, start = 0, count = 20 } = options;
    if (!ip) {
        return { success: false, error: 'Missing ip parameter' };
    }
    try {
        const { env } = context;
        const db = getDatabase(env);
        if (!db || typeof db.queryAll !== 'function' || typeof db.queryFirst !== 'function') {
            return { success: false, error: 'D1 not available' };
        }
        const totalRow = await db.queryFirst(
            `SELECT COUNT(*) AS c FROM files WHERE upload_ip = ?`, [ip]);
        const total = Number(totalRow?.c || 0);
        const pageRows = await db.queryAll(
            `SELECT id, metadata FROM files WHERE upload_ip = ? ` +
            `ORDER BY timestamp DESC, id ASC LIMIT ? OFFSET ?`,
            [ip, Math.max(1, count), Math.max(0, start)]);
        const files = pageRows.map(row => ({ id: row.id, metadata: JSON.parse(row.metadata || '{}') }));
        return { files, total, success: true };
    } catch (error) {
        console.error('Error listing files by IP from D1:', error);
        return { files: [], total: 0, success: false, error: error.message };
    }
}

/**
 * 直接用 D1 SQL 取去重标签（供标签联想用，避免全量解析索引）。
 * 仅 D1 可用；非 D1 返回 success:false，调用方回退到 readIndex。
 */
export async function listDistinctTagsFromD1(context) {
    const { env } = context;
    const db = getDatabase(env);
    if (!db || typeof db.queryAll !== 'function') {
        return { success: false, error: 'D1 not available' };
    }
    try {
        const rows = await db.queryAll(
            "SELECT DISTINCT LOWER(TRIM(je.value)) AS tag FROM files, json_each(json_extract(metadata, '$.Tags')) AS je " +
            "WHERE timestamp IS NOT NULL AND typeof(je.value) = 'text' AND TRIM(je.value) != ''");
        const tags = rows.map(r => r.tag).filter(Boolean).sort();
        return { success: true, tags };
    } catch (error) {
        console.error('Error listing distinct tags from D1:', error);
        return { success: false, error: error.message };
    }
}

// ============= 前台 SQL 直查（公开列表 / 随机图） =============
// 背景：免费版 CPU 只有 10ms，前台两个接口原来都 readIndex count:-1 全量
// 取回 16k 文件再在 JS 里过滤/分页/挑随机，每次缓存未命中都要解析约 10MB
// 索引（两次约 66ms），必超限。改成 D1 SQL 直查后每次只解析返回的少量行。
// 注意：两个接口的“功能已禁用返回 403”检查本来就在 onRequest 里、
// 在任何 readIndex 调用之前，所以 403 路径本来就不解析索引；这里改的是
// 功能启用后的缓存未命中路径。D1 不可用时返回 success:false，调用方回退旧路。

// 公开列表按扩展名分类型的扩展名表，与 functions/api/public/list.js
// 旧的 JS 过滤（imageExts/videoExts/audioExts）逐字一致。
// 注意 ogg 同时在 video 和 audio 里；other = 不属于以上三类。
export const PUBLIC_LIST_IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'];
export const PUBLIC_LIST_VIDEO_EXTS = ['mp4', 'webm', 'ogg', 'mov', 'm4v', 'mkv', 'avi', '3gp', 'mpeg', 'mpg', 'flv', 'wmv', 'ts', 'rmvb'];
export const PUBLIC_LIST_AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'wma', 'ape', 'opus'];

// 扩展名 → MIME 推断 CASE（与 mimeTypes.js 的 FILE_TYPES_BY_EXTENSION 同步），
// 用于在 SQL 里复现 matchesFileType 的“FileType 缺失/通用时按扩展名兜底”逻辑。
// LIKE '%.ext' 只匹配以该扩展名结尾的 id，即 getFileExtension 取到的扩展名。
const INFERRED_MIME_CASE = (() => {
    const whens = [];
    for (const [ext, mime] of FILE_TYPES_BY_EXTENSION) {
        whens.push(`WHEN LOWER(id) LIKE '%.${ext}' THEN '${mime}'`);
    }
    return `(CASE ${whens.join(' ')} ELSE '' END)`;
})();

const GENERIC_MIME_TYPES = ['application/octet-stream', 'binary/octet-stream', 'application/x-www-form-urlencoded'];
const GENERIC_MIME_LIST = GENERIC_MIME_TYPES.map(t => `'${t}'`).join(', ');

// 公开列表的类型过滤 SQL 片段（按扩展名，与旧 JS 的 getFileExt 判定一致）。
// fileType: ''=不过滤，'image'/'video'/'audio'/'other'；未知值按不过滤处理（与旧 switch default 一致）。
function buildPublicTypeClause(fileType) {
    const likeList = exts => '(' + exts.map(e => `LOWER(id) LIKE '%.${e}'`).join(' OR ') + ')';
    switch (fileType) {
        case 'image': return likeList(PUBLIC_LIST_IMAGE_EXTS);
        case 'video': return likeList(PUBLIC_LIST_VIDEO_EXTS);
        case 'audio': return likeList(PUBLIC_LIST_AUDIO_EXTS);
        case 'other':
            return `NOT (${likeList(PUBLIC_LIST_IMAGE_EXTS)} OR ${likeList(PUBLIC_LIST_VIDEO_EXTS)} OR ${likeList(PUBLIC_LIST_AUDIO_EXTS)})`;
        default: return '';
    }
}

// 随机接口的类型过滤 SQL 片段，复现 matchesFileType(fileType, name, wanted) 的语义：
// 明确的非通用 MIME 按 MIME 子串匹配；MIME 缺失/通用时按扩展名推断的 MIME 子串匹配。
// wanted 含 '' 表示关闭类型过滤（返回 null = 不加条件）；返回 { clause, params }。
function buildMatchesFileTypeClause(wantedTypes) {
    const wantedArr = Array.isArray(wantedTypes) ? wantedTypes : [];
    if (wantedArr.some(w => String(w) === '')) return null;
    const wanted = wantedArr.map(w => String(w).toLowerCase()).filter(Boolean);
    if (wanted.length === 0) return null;
    const escLike = s => String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const patterns = wanted.map(w => '%' + escLike(w) + '%');
    const realMime = `(file_type IS NOT NULL AND TRIM(file_type) != '' AND LOWER(file_type) NOT IN (${GENERIC_MIME_LIST}))`;
    const genericMime = `(file_type IS NULL OR TRIM(file_type) = '' OR LOWER(file_type) IN (${GENERIC_MIME_LIST}))`;
    const mimeLikes = patterns.map(() => `LOWER(file_type) LIKE ? ESCAPE '\\'`).join(' OR ');
    const inferredLikes = patterns.map(() => `${INFERRED_MIME_CASE} LIKE ? ESCAPE '\\'`).join(' OR ');
    return {
        clause: `((${realMime} AND (${mimeLikes})) OR (${genericMime} AND (${inferredLikes})))`,
        params: [...patterns, ...patterns]
    };
}

// 随机接口的方向过滤 SQL 片段，复现旧 JS 的宽高比判定（SQUARE_THRESHOLD 0.1）：
// 横图 ratio > 1.1，竖图 ratio < 0.9，方图 0.9 <= ratio <= 1.1；无尺寸信息的行排除。
// 用乘法避免除零；orientation 为空或无效值时返回 ''（不过滤）。
function buildOrientationClause(orientation) {
    const w = "CAST(json_extract(metadata, '$.Width') AS REAL)";
    const h = "CAST(json_extract(metadata, '$.Height') AS REAL)";
    const hasDims = `(${w} IS NOT NULL AND ${w} > 0 AND ${h} IS NOT NULL AND ${h} > 0)`;
    switch (orientation) {
        case 'landscape': return `${hasDims} AND ${w} > 1.1 * ${h}`;
        case 'portrait': return `${hasDims} AND ${w} < 0.9 * ${h}`;
        case 'square': return `${hasDims} AND ${w} >= 0.9 * ${h} AND ${w} <= 1.1 * ${h}`;
        default: return '';
    }
}

/**
 * 直接用 D1 SQL 查公开浏览文件列表（供 /api/public/list），不全量解析索引。
 * 分页、搜索、文件类型过滤全部下推到 SQL，只解析返回的当页行。
 * 语义与旧 readIndex + JS 过滤路对齐：
 * - 只含 TimeStamp 的文件、按 TimeStamp 倒序、id 升序作并列决胜；
 * - accessStatus='normal'（ListType/Label 的屏蔽判定与 listFilesFromD1 一致）；
 * - 搜索只匹配 id 子串（不含 FileName，与旧 file.id.includes 一致）；
 * - 类型按扩展名判定（与旧 handler 的 imageExts/videoExts/audioExts 一致，
 *   ogg 同时算 video 和 audio，other = 不属于三类）；
 * - totalCount 是目录前缀下的递归计数（不过滤 search/type，与旧 readIndex 的
 *   totalCount 一致，即使 recursive=false 也是递归计数）；
 * - filteredTotalCount 是 search/type 过滤后的计数（分页集上的计数）。
 * 仅 D1 可用；非 D1 返回 success:false，调用方回退到 readIndex + 缓存旧路。
 */
export async function listPublicFilesFromD1(context, options = {}) {
    const { env } = context;
    const db = getDatabase(env);
    if (!db || typeof db.queryAll !== 'function' || typeof db.queryFirst !== 'function') {
        return { success: false, error: 'D1 not available' };
    }
    try {
        const {
            directory = '', includeSubdirFiles = false, search = '', fileType = '',
            start = 0, count = 50
        } = options;
        const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';
        const escLike = s => String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
        // “正常”= 未屏蔽。直接写正向条件，不能写 NOT (blocked)：SQL 三值逻辑下
        // list_type/label 为 NULL 的行会让整个表达式为 NULL 而被排除。
        const normalAccess = `(list_type IS NULL OR list_type != 'Block') AND (label IS NULL OR label != 'adult' OR list_type = 'White')`;
        const baseWhere = `timestamp IS NOT NULL AND ${normalAccess}`;
        const mainDir = dirPrefix === '' ? '' : ` AND directory LIKE ? ESCAPE '\\'`;
        const mainParams = dirPrefix === '' ? [] : [escLike(dirPrefix) + '%'];
        const directDir = dirPrefix === '' ? ' AND directory IS NULL' : ' AND directory = ?';
        const directParams = dirPrefix === '' ? [] : [dirPrefix];
        const searchClause = search ? ` AND LOWER(id) LIKE ? ESCAPE '\\'` : '';
        const searchParams = search ? ['%' + escLike(String(search).toLowerCase()) + '%'] : [];
        const typeClause = buildPublicTypeClause(fileType);
        const typeSql = typeClause ? ` AND ${typeClause}` : '';

        const totalRow = await db.queryFirst(
            `SELECT COUNT(*) AS c FROM files WHERE ${baseWhere}${mainDir}`, mainParams);
        const totalCount = Number(totalRow?.c || 0);

        // 分页集：不含子目录时只取直接文件；含子目录时取主集
        const pageDir = includeSubdirFiles ? mainDir : directDir;
        const pageDirParams = includeSubdirFiles ? mainParams : directParams;
        const pageWhere = `${baseWhere}${pageDir}${searchClause}${typeSql}`;
        const pageParams = [...pageDirParams, ...searchParams];
        const filteredRow = await db.queryFirst(
            `SELECT COUNT(*) AS c FROM files WHERE ${pageWhere}`, pageParams);
        const filteredTotalCount = Number(filteredRow?.c || 0);

        const startIndex = Math.max(0, start);
        let pageRows;
        if (count === -1) {
            pageRows = await db.queryAll(
                `SELECT id, metadata FROM files WHERE ${pageWhere} ORDER BY timestamp DESC, id ASC`, pageParams);
        } else {
            pageRows = await db.queryAll(
                `SELECT id, metadata FROM files WHERE ${pageWhere} ORDER BY timestamp DESC, id ASC LIMIT ? OFFSET ?`,
                [...pageParams, Math.max(1, count), startIndex]);
        }
        const files = pageRows.map(row => ({ id: row.id, metadata: JSON.parse(row.metadata || '{}') }));

        const directRow = await db.queryFirst(
            `SELECT COUNT(*) AS c FROM files WHERE ${baseWhere}${directDir}`, directParams);
        const directFileCount = Number(directRow?.c || 0);

        // 直接子目录：与 listFilesFromD1 同款取法（accessStatus 过滤后的集合里取第一级）
        const dirsClause = dirPrefix === ''
            ? 'directory IS NOT NULL'
            : "directory LIKE ? ESCAPE '\\' AND directory != ?";
        const dirsVals = dirPrefix === '' ? [] : [escLike(dirPrefix) + '%', dirPrefix];
        const dirRows = await db.queryAll(
            `SELECT DISTINCT directory AS d FROM files WHERE ${baseWhere} AND ${dirsClause}`,
            [...dirsVals]);
        const directories = new Set();
        for (const r of dirRows) {
            const d = r.d;
            if (!d || !d.startsWith(dirPrefix)) continue;
            const rel = d.substring(dirPrefix.length);
            const i = rel.indexOf('/');
            if (i !== -1) directories.add(dirPrefix + rel.substring(0, i));
        }

        return {
            files,
            directories: Array.from(directories),
            totalCount,
            filteredTotalCount,
            directFileCount,
            directFolderCount: directories.size,
            indexLastUpdated: Date.now(),
            returnedCount: files.length,
            success: true
        };
    } catch (error) {
        console.error('Error listing public files from D1:', error);
        return {
            files: [],
            directories: [],
            totalCount: 0,
            filteredTotalCount: 0,
            indexLastUpdated: Date.now(),
            returnedCount: 0,
            success: false,
            error: error.message
        };
    }
}

/**
 * 直接用 D1 SQL 随机取一个文件（供 /random），不全量取回再挑。
 * 用 ORDER BY RANDOM() LIMIT 1 在 D1 里随机，只返回一行；类型与方向过滤
 * 都在 SQL 里做（复现 matchesFileType + 宽高比判定）。
 * 语义与旧 readIndex + JS 过滤路对齐：只含 TimeStamp 的文件、
 * accessStatus='normal'、目录递归前缀匹配。
 * 返回 { success, file }：file 为 { name, FileType, Width, Height }，无匹配时为 null。
 * success:false 表示 D1 不可用/查询出错，调用方回退到 readIndex + 缓存旧路；
 * success:true + file:null 表示查询成功但无匹配文件（调用方不要回退旧路，
 * 否则会在 D1 明明可用时又去全量解析索引）。
 */
export async function getRandomFileFromD1(context, options = {}) {
    const { env } = context;
    const db = getDatabase(env);
    if (!db || typeof db.queryAll !== 'function') {
        return { success: false, file: null, error: 'D1 not available' };
    }
    try {
        const { directory = '', fileType = ['image'], orientation = '' } = options;
        const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';
        const escLike = s => String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
        // “正常”= 未屏蔽。直接写正向条件，不能写 NOT (blocked)：SQL 三值逻辑下
        // list_type/label 为 NULL 的行会让整个表达式为 NULL 而被排除。
        const normalAccess = `(list_type IS NULL OR list_type != 'Block') AND (label IS NULL OR label != 'adult' OR list_type = 'White')`;
        const whereParts = [`timestamp IS NOT NULL`, normalAccess];
        const params = [];
        if (dirPrefix !== '') {
            whereParts.push("directory LIKE ? ESCAPE '\\'");
            params.push(escLike(dirPrefix) + '%');
        }
        const typeClause = buildMatchesFileTypeClause(fileType);
        if (typeClause) {
            whereParts.push(typeClause.clause);
            params.push(...typeClause.params);
        }
        const orientClause = buildOrientationClause(orientation);
        if (orientClause) whereParts.push(orientClause);

        const rows = await db.queryAll(
            `SELECT id, metadata FROM files WHERE ${whereParts.join(' AND ')} ORDER BY RANDOM() LIMIT 1`,
            params);
        if (!rows || rows.length === 0) {
            return { success: true, file: null };
        }
        const md = JSON.parse(rows[0].metadata || '{}');
        return {
            success: true,
            file: { name: rows[0].id, FileType: md.FileType, Width: md.Width, Height: md.Height }
        };
    } catch (error) {
        console.error('Error getting random file from D1:', error);
        return { success: false, file: null, error: error.message };
    }
}

/**
 * 重建索引（从数据库中的所有文件重新构建索引）
 * @param {Object} context - 上下文对象
 * @param {Function} progressCallback - 进度回调函数
 */
export async function rebuildIndex(context, progressCallback = null) {
    const { env, waitUntil } = context;
    const db = getDatabase(env);

    try {
        console.log('Starting index rebuild...');
        
        let cursor = null;
        let processedCount = 0;
        const newIndex = {
            files: [],
            lastUpdated: Date.now(),
            totalCount: 0,
            lastOperationId: null
        };

        // 分批读取所有文件
        while (true) {
            const response = await db.list({
                limit: KV_LIST_LIMIT,
                cursor: cursor
            });

            cursor = response.cursor;

            for (const item of response.keys) {
                // 跳过管理相关的键
                if (item.name.startsWith('manage@') || item.name.startsWith('chunk_')) {
                    continue;
                }

                // 跳过没有元数据的文件
                if (!item.metadata || !item.metadata.TimeStamp) {
                    continue;
                }

                // 构建文件索引项
                const fileItem = {
                    id: item.name,
                    metadata: item.metadata || {}
                };

                newIndex.files.push(fileItem);
                processedCount++;

                // 报告进度
                if (progressCallback && processedCount % 100 === 0) {
                    progressCallback(processedCount);
                }
            }

            if (!cursor) break;
            
            // 添加协作点
            await new Promise(resolve => setTimeout(resolve, 10));
        }

        // 按时间戳倒序排序
        newIndex.files.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);

        newIndex.totalCount = newIndex.files.length;

        // 保存新索引（使用分块格式）
        const saveSuccess = await saveChunkedIndex(context, newIndex);
        if (!saveSuccess) {
            console.error('Failed to save chunked index during rebuild');
            return {
                success: false,
                error: 'Failed to save rebuilt index'
            };
        }

        // 清除旧的操作记录和多余索引
        waitUntil(deleteAllOperations(context));
        waitUntil(clearChunkedIndex(context, true));


        console.log(`Index rebuild completed. Processed ${processedCount} files, indexed ${newIndex.totalCount} files.`);
        return {
            success: true,
            processedCount,
            indexedCount: newIndex.totalCount
        };
        
    } catch (error) {
        console.error('Error rebuilding index:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * 获取索引信息
 * @param {Object} context - 上下文对象
 * @param {Object} options - 统计选项
 */
export async function getIndexInfo(context, options = {}) {
    try {
        const index = await getIndex(context);

        // 检查索引是否成功获取
        if (index.success === false) {
            return {
                success: false,
                error: 'Failed to retrieve index',
                message: 'Index is not available or corrupted'
            }
        }

        // 统计各渠道文件数量
        const channelStats = Object.create(null);
        const directoryStats = Object.create(null);
        const typeStats = Object.create(null);
        const uploadTrend = createUploadTrendAccumulator(index.files, options);
        
        index.files.forEach(file => {
            const metadata = file.metadata || {};

            // 渠道统计
            const channel = normalizeChannel(metadata.Channel);
            incrementStat(channelStats, channel);

            // 目录统计
            const dir = metadata.Directory || extractDirectory(file.id) || '/';
            incrementStat(directoryStats, dir);
            
            // 类型统计
            let listType = metadata.ListType || 'None';
            const label = metadata.Label || 'None';
            if (listType !== 'White' && label === 'adult') {
                listType = 'Block';
            }
            incrementStat(typeStats, listType);

            addUploadTrendPoint(uploadTrend, metadata, channel);
        });

        return {
            success: true,
            totalFiles: index.totalCount,
            lastUpdated: index.lastUpdated,
            channelStats,
            directoryStats,
            typeStats,
            uploadTrend: finalizeUploadTrend(uploadTrend),
            oldestFile: index.files[index.files.length - 1],
            newestFile: index.files[0]
        };
    } catch (error) {
        console.error('Error getting index info:', error);
        return null;
    }
}

/**
 * 用 D1 SQL 直接算管理端总览统计（供 list?action=info），不解析整个索引。
 * 与 getIndexInfo 返回完全相同的结构；D1 不可用时返回 success:false，调用方回退到 getIndexInfo。
 * 全部聚合都在 D1 里做，只回传分组后的少量行，Worker 侧 CPU 占用与文件总数无关。
 * 语义对齐点：只算 timestamp IS NOT NULL 的行（与索引重建时跳过无 TimeStamp 的行一致）；
 * 根目录在提取列里是 NULL（与 listFilesFromD1 一致）；目录/渠道/类型统计的归一化规则与 getIndexInfo 相同。
 */
export async function getIndexInfoFromD1(context, options = {}) {
    try {
        const { env } = context;
        const db = getDatabase(env);
        if (!db || typeof db.queryAll !== 'function') {
            return { success: false, error: 'D1 not available' };
        }

        const baseFilter = 'timestamp IS NOT NULL';

        const totalRow = await db.queryFirst(
            `SELECT COUNT(*) AS c, ROUND(COALESCE(SUM(CAST(file_size AS REAL)), 0), 2) AS mb FROM files WHERE ${baseFilter}`);
        const totalFiles = Number(totalRow?.c || 0);

        const channelRows = await db.queryAll(
            `SELECT channel, COUNT(*) AS c FROM files WHERE ${baseFilter} GROUP BY channel`);
        const channelStats = Object.create(null);
        for (const row of channelRows) {
            const key = normalizeChannel(row.channel);
            channelStats[key] = (channelStats[key] || 0) + Number(row.c || 0);
        }

        const directoryRows = await db.queryAll(
            `SELECT directory, COUNT(*) AS c FROM files WHERE ${baseFilter} GROUP BY directory`);
        const directoryStats = Object.create(null);
        for (const row of directoryRows) {
            // 根目录在提取列里是 NULL；id 不含 '/' 的空目录文件也是根目录，
            // 与 getIndexInfo 的 `metadata.Directory || extractDirectory(id) || '/'` 一致。
            // id 含 '/' 但 Directory 为空的极少数行在下面单独处理。
            const key = row.directory ? row.directory : '/';
            directoryStats[key] = (directoryStats[key] || 0) + Number(row.c || 0);
        }
        const slashIdRows = await db.queryAll(
            `SELECT id FROM files WHERE ${baseFilter} AND directory IS NULL AND instr(id, '/') > 0`);
        for (const row of slashIdRows) {
            directoryStats['/'] = (directoryStats['/'] || 0) - 1;
            const dir = extractDirectory(row.id) || '/';
            directoryStats[dir] = (directoryStats[dir] || 0) + 1;
        }

        const typeRows = await db.queryAll(
            `SELECT list_type, label, COUNT(*) AS c FROM files WHERE ${baseFilter} GROUP BY list_type, label`);
        const typeStats = Object.create(null);
        for (const row of typeRows) {
            let listType = row.list_type || 'None';
            const label = row.label || 'None';
            if (listType !== 'White' && label === 'adult') {
                listType = 'Block';
            }
            typeStats[listType] = (typeStats[listType] || 0) + Number(row.c || 0);
        }

        // 新旧文件：索引里 files[0] 最新、最后一条最旧；排序与 listFilesFromD1 一致。
        const newestRow = await db.queryFirst(
            `SELECT id, metadata FROM files WHERE ${baseFilter} ORDER BY timestamp DESC, id ASC LIMIT 1`);
        const oldestRow = await db.queryFirst(
            `SELECT id, metadata FROM files WHERE ${baseFilter} ORDER BY timestamp ASC, id ASC LIMIT 1`);
        const newestFile = newestRow ? { id: newestRow.id, metadata: JSON.parse(newestRow.metadata || '{}') } : null;
        const oldestFile = oldestRow ? { id: oldestRow.id, metadata: JSON.parse(oldestRow.metadata || '{}') } : null;

        // 趋势：先拿时间范围复用 createUploadTrendAccumulator 的分桶逻辑，
        // 再用一条按（天、渠道、渠道名）聚合的 SQL 把计数喂进去。
        const rangeRow = await db.queryFirst(
            `SELECT MIN(timestamp) AS mn, MAX(timestamp) AS mx FROM files WHERE ${baseFilter}`);
        const minTs = Number(rangeRow?.mn || 0);
        const maxTs = Number(rangeRow?.mx || 0);
        const accumulator = createUploadTrendAccumulator(
            minTs > 0 && maxTs > 0
                ? [{ metadata: { TimeStamp: maxTs } }, { metadata: { TimeStamp: minTs } }]
                : [],
            options);
        if (accumulator.enabled) {
            const tzMs = accumulator.timezoneOffset * 60 * 1000;
            const trendRows = await db.queryAll(
                `SELECT CAST((timestamp - ?) / 86400000 AS INTEGER) AS day, channel, channel_name, COUNT(*) AS c ` +
                `FROM files WHERE ${baseFilter} GROUP BY day, channel, channel_name`,
                [tzMs]);
            for (const row of trendRows) {
                const channel = normalizeChannel(row.channel);
                addUploadTrendPoints(accumulator, Number(row.day), channel, row.channel_name, Number(row.c || 0));
            }
        }

        return {
            success: true,
            totalFiles,
            lastUpdated: Date.now(),
            channelStats,
            directoryStats,
            typeStats,
            uploadTrend: finalizeUploadTrend(accumulator),
            oldestFile,
            newestFile
        };
    } catch (error) {
        console.error('Error getting index info from D1:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 用 D1 SQL 直接算容量统计（供 quota GET），与 getIndexMeta 的
 * channelStats/totalSizeMB/totalCount 语义一致，但数值是实时的，
 * 不再冻结在上次重建/合并的时间点。
 * saveChunkedIndex 里 channelStats 按 ChannelName 分组、usedMB 累加 FileSize（MB 文本），这里同样。
 */
export async function getQuotaStatsFromD1(context) {
    try {
        const { env } = context;
        const db = getDatabase(env);
        if (!db || typeof db.queryAll !== 'function') {
            return { success: false, error: 'D1 not available' };
        }
        const totalRow = await db.queryFirst(
            `SELECT COUNT(*) AS c, ROUND(COALESCE(SUM(CAST(file_size AS REAL)), 0), 2) AS mb FROM files WHERE timestamp IS NOT NULL`);
        const nameRows = await db.queryAll(
            `SELECT channel_name, COUNT(*) AS c, SUM(CAST(file_size AS REAL)) AS mb ` +
            `FROM files WHERE timestamp IS NOT NULL AND channel_name IS NOT NULL AND channel_name != '' GROUP BY channel_name`);
        const channelStats = {};
        for (const row of nameRows) {
            channelStats[row.channel_name] = {
                usedMB: Number(row.mb || 0),
                fileCount: Number(row.c || 0)
            };
        }
        return {
            success: true,
            totalCount: Number(totalRow?.c || 0),
            totalSizeMB: Number(totalRow?.mb || 0),
            channelStats,
            lastUpdated: Date.now()
        };
    } catch (error) {
        console.error('Error getting quota stats from D1:', error);
        return { success: false, error: error.message };
    }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TREND_MAX_POINTS = 90;
const MAX_TREND_POINTS = 366;
const DEFAULT_TREND_SERIES_LIMIT = 8;
const MAX_TREND_SERIES_LIMIT = 20;

function incrementStat(stats, key) {
    const normalizedKey = normalizeTrendKey(key);
    stats[normalizedKey] = (stats[normalizedKey] || 0) + 1;
}

function normalizeChannel(channel) {
    if (channel === 'TelegramNew') {
        return 'Telegram';
    }
    return normalizeTrendKey(channel, 'Telegraph');
}

function normalizeTrendKey(value, fallback = 'Unknown') {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed || fallback;
    }
    if (value === null || value === undefined) {
        return fallback;
    }
    return String(value);
}

function normalizeInteger(value, defaultValue, min, max) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
        return defaultValue;
    }
    return Math.min(max, Math.max(min, parsed));
}

function getLocalDayNumber(timestamp, timezoneOffset) {
    return Math.floor((timestamp - timezoneOffset * 60 * 1000) / DAY_MS);
}

function getValidTimestamp(metadata) {
    const timestamp = Number(metadata?.TimeStamp);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function formatTrendDay(dayNumber) {
    return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

function parseTrendDate(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) {
        return null;
    }

    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const day = Number.parseInt(match[3], 10);
    const date = new Date(Date.UTC(year, month - 1, day));

    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return null;
    }

    return Math.floor(date.getTime() / DAY_MS);
}

function getTrendDayRange(files, timezoneOffset, options = {}) {
    let newestDay = null;
    let oldestDay = null;
    const optionStartDay = parseTrendDate(options.startDate);
    const optionEndDay = parseTrendDate(options.endDate);

    // The index is maintained in timestamp-desc order, so this avoids sorting.
    for (let i = 0; i < files.length; i++) {
        const timestamp = getValidTimestamp(files[i].metadata);
        if (timestamp !== null) {
            newestDay = getLocalDayNumber(timestamp, timezoneOffset);
            break;
        }
    }

    for (let i = files.length - 1; i >= 0; i--) {
        const timestamp = getValidTimestamp(files[i].metadata);
        if (timestamp !== null) {
            oldestDay = getLocalDayNumber(timestamp, timezoneOffset);
            break;
        }
    }

    if (optionStartDay !== null || optionEndDay !== null) {
        const startDay = optionStartDay !== null ? optionStartDay : (oldestDay !== null ? oldestDay : optionEndDay);
        const endDay = optionEndDay !== null ? optionEndDay : (newestDay !== null ? newestDay : optionStartDay);
        return startDay <= endDay
            ? { startDay, endDay }
            : { startDay: endDay, endDay: startDay };
    }

    if (newestDay === null || oldestDay === null) {
        return null;
    }

    if (oldestDay > newestDay) {
        return { startDay: newestDay, endDay: oldestDay };
    }

    return { startDay: oldestDay, endDay: newestDay };
}

function buildTrendBucketLabels(startDay, endDay, bucketSizeDays, bucketCount) {
    const labels = [];
    for (let i = 0; i < bucketCount; i++) {
        const bucketStartDay = startDay + i * bucketSizeDays;
        const bucketEndDay = Math.min(bucketStartDay + bucketSizeDays - 1, endDay);
        labels.push(bucketStartDay === bucketEndDay
            ? formatTrendDay(bucketStartDay)
            : `${formatTrendDay(bucketStartDay)} - ${formatTrendDay(bucketEndDay)}`);
    }
    return labels;
}

function createUploadTrendAccumulator(files, options) {
    const timezoneOffset = normalizeInteger(options.timezoneOffset, 0, -14 * 60, 14 * 60);
    const maxPoints = normalizeInteger(options.maxPoints, DEFAULT_TREND_MAX_POINTS, 7, MAX_TREND_POINTS);
    const seriesLimit = normalizeInteger(options.seriesLimit, DEFAULT_TREND_SERIES_LIMIT, 1, MAX_TREND_SERIES_LIMIT);
    const range = getTrendDayRange(files, timezoneOffset, options);

    if (!range) {
        return {
            enabled: false,
            timezoneOffset,
            maxPoints,
            seriesLimit
        };
    }

    const spanDays = range.endDay - range.startDay + 1;
    const bucketSizeDays = Math.max(1, Math.ceil(spanDays / maxPoints));
    const bucketCount = Math.ceil(spanDays / bucketSizeDays);

    return {
        enabled: true,
        timezoneOffset,
        maxPoints,
        seriesLimit,
        startDay: range.startDay,
        endDay: range.endDay,
        bucketSizeDays,
        bucketCount,
        labels: buildTrendBucketLabels(range.startDay, range.endDay, bucketSizeDays, bucketCount),
        total: Array(bucketCount).fill(0),
        channelGroups: new Map(),
        channelNameGroups: new Map()
    };
}

function addUploadTrendPoint(accumulator, metadata, channel) {
    if (!accumulator.enabled) {
        return;
    }

    const timestamp = getValidTimestamp(metadata);
    if (timestamp === null) {
        return;
    }

    const dayNumber = getLocalDayNumber(timestamp, accumulator.timezoneOffset);
    const bucketIndex = Math.floor((dayNumber - accumulator.startDay) / accumulator.bucketSizeDays);
    if (bucketIndex < 0 || bucketIndex >= accumulator.bucketCount) {
        return;
    }

    const channelName = normalizeTrendKey(metadata.ChannelName, channel);

    accumulator.total[bucketIndex] += 1;
    addTrendGroupPoint(accumulator.channelGroups, channel, bucketIndex);
    addTrendGroupPoint(accumulator.channelNameGroups, channelName, bucketIndex);
}

function addTrendGroupPoint(groups, key, bucketIndex, count = 1) {
    const normalizedKey = normalizeTrendKey(key);
    let entry = groups.get(normalizedKey);
    if (!entry) {
        entry = {
            total: 0,
            buckets: new Map()
        };
        groups.set(normalizedKey, entry);
    }

    entry.total += count;
    entry.buckets.set(bucketIndex, (entry.buckets.get(bucketIndex) || 0) + count);
}

/**
 * 把一组已按（天、渠道、渠道名）聚合好的计数喂给趋势累计器，
 * 与 addUploadTrendPoint 逐条喂的效果一致，但不需要逐条读文件。
 * dayNumber 已是按 accumulator.timezoneOffset 算好的本地天数，
 * channel 已是 normalizeChannel 之后的值。
 */
function addUploadTrendPoints(accumulator, dayNumber, channel, channelName, count) {
    if (!accumulator.enabled) {
        return;
    }

    const bucketIndex = Math.floor((dayNumber - accumulator.startDay) / accumulator.bucketSizeDays);
    if (bucketIndex < 0 || bucketIndex >= accumulator.bucketCount) {
        return;
    }

    const normalizedChannelName = normalizeTrendKey(channelName, channel);

    accumulator.total[bucketIndex] += count;
    addTrendGroupPoint(accumulator.channelGroups, channel, bucketIndex, count);
    addTrendGroupPoint(accumulator.channelNameGroups, normalizedChannelName, bucketIndex, count);
}

function buildTrendSeries(groups, bucketCount, seriesLimit) {
    const selectedEntries = selectTopTrendEntries(groups, seriesLimit);
    const selectedNames = new Set(selectedEntries.map(([name]) => name));
    const series = selectedEntries.map(([name, entry]) => ({
        name,
        total: entry.total,
        data: buildTrendSeriesData(entry, bucketCount)
    }));

    if (groups.size > selectedEntries.length) {
        const otherData = Array(bucketCount).fill(0);
        let otherTotal = 0;

        for (const [name, entry] of groups.entries()) {
            if (selectedNames.has(name)) {
                continue;
            }
            otherTotal += entry.total;
            entry.buckets.forEach((count, bucketIndex) => {
                otherData[bucketIndex] += count;
            });
        }

        series.push({
            name: '__other__',
            isOther: true,
            total: otherTotal,
            data: otherData
        });
    }

    return {
        series,
        totalSeries: groups.size,
        limited: groups.size > selectedEntries.length
    };
}

function selectTopTrendEntries(groups, seriesLimit) {
    const topEntries = [];

    for (const entry of groups.entries()) {
        insertTopTrendEntry(topEntries, entry, seriesLimit);
    }

    return topEntries;
}

function insertTopTrendEntry(topEntries, candidate, seriesLimit) {
    let insertIndex = -1;

    for (let i = 0; i < topEntries.length; i++) {
        if (compareTrendEntry(candidate, topEntries[i]) < 0) {
            insertIndex = i;
            break;
        }
    }

    if (insertIndex === -1) {
        if (topEntries.length < seriesLimit) {
            topEntries.push(candidate);
        }
        return;
    }

    topEntries.splice(insertIndex, 0, candidate);
    if (topEntries.length > seriesLimit) {
        topEntries.pop();
    }
}

function compareTrendEntry(left, right) {
    if (right[1].total !== left[1].total) {
        return right[1].total - left[1].total;
    }
    return left[0].localeCompare(right[0]);
}

function buildTrendSeriesData(entry, bucketCount) {
    const data = Array(bucketCount).fill(0);
    entry.buckets.forEach((count, bucketIndex) => {
        data[bucketIndex] = count;
    });
    return data;
}

function finalizeUploadTrend(accumulator) {
    const emptyGroup = {
        series: [],
        totalSeries: 0,
        limited: false
    };

    if (!accumulator.enabled) {
        return {
            labels: [],
            total: [],
            bucketSizeDays: 1,
            maxPoints: accumulator.maxPoints,
            seriesLimit: accumulator.seriesLimit,
            range: null,
            groupBy: {
                channel: emptyGroup,
                channelName: emptyGroup
            }
        };
    }

    return {
        labels: accumulator.labels,
        total: accumulator.total,
        bucketSizeDays: accumulator.bucketSizeDays,
        maxPoints: accumulator.maxPoints,
        seriesLimit: accumulator.seriesLimit,
        range: {
            startDate: formatTrendDay(accumulator.startDay),
            endDate: formatTrendDay(accumulator.endDay),
            timezoneOffset: accumulator.timezoneOffset
        },
        groupBy: {
            channel: buildTrendSeries(accumulator.channelGroups, accumulator.bucketCount, accumulator.seriesLimit),
            channelName: buildTrendSeries(accumulator.channelNameGroups, accumulator.bucketCount, accumulator.seriesLimit)
        }
    };
}

/**
 * 获取索引元数据（轻量级，只读取 meta，不读取整个索引）
 * 用于容量检查等场景，避免读取整个索引
 * @param {Object} context - 上下文对象
 * @returns {Object} 索引元数据，包含 totalCount, totalSizeMB, channelStats 等
 */
export async function getIndexMeta(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            return {
                success: false,
                totalCount: 0,
                totalSizeMB: 0,
                channelStats: {}
            };
        }

        const metadata = JSON.parse(metadataStr);
        return {
            success: true,
            totalCount: metadata.totalCount || 0,
            totalSizeMB: metadata.totalSizeMB || 0,
            channelStats: metadata.channelStats || {},
            lastUpdated: metadata.lastUpdated
        };
    } catch (error) {
        console.error('Error getting index meta:', error);
        return {
            success: false,
            totalCount: 0,
            totalSizeMB: 0,
            channelStats: {}
        };
    }
}

/* ============= 原子操作相关函数 ============= */

/**
 * 生成唯一的操作ID
 */
function generateOperationId() {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 9);
    return `${timestamp}_${random}`;
}

/**
 * 记录原子操作
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @param {string} type - 操作类型
 * @param {Object} data - 操作数据
 */
async function recordOperation(context, type, data) {
    const { env } = context;
    const db = getDatabase(env);

    const operationId = generateOperationId();
    const operation = {
        type,
        timestamp: Date.now(),
        data
    };
    
    const operationKey = OPERATION_KEY_PREFIX + operationId;
    await db.put(operationKey, JSON.stringify(operation));

    return operationId;
}

/**
 * 获取所有待处理的操作
 * @param {Object} context - 上下文对象
 * @param {string} lastOperationId - 最后处理的操作ID
 */
async function getAllPendingOperations(context, lastOperationId = null) {
    const { env } = context;
    const db = getDatabase(env);

    const limit = 30;
    // 多取一条判断是否需要续批，D1 直接返回操作内容。
    if (typeof db.listIndexOperations === 'function' && typeof db.deleteIndexOperations === 'function') {
        const rows = await db.listIndexOperations({ limit: limit + 1 });
        return { operations: rows.slice(0, limit), isAll: rows.length <= limit };
    }

    const keys = [];
    let cursor;
    do {
        const page = await db.list({ prefix: OPERATION_KEY_PREFIX, limit: limit + 1, cursor });
        for (const { name } of page.keys) {
            if (lastOperationId && name <= OPERATION_KEY_PREFIX + lastOperationId) continue;
            keys.push(name);
            if (keys.length > limit) break;
        }
        cursor = page.cursor;
    } while (cursor && keys.length <= limit);

    // 保持列举顺序。读取失败时由查询接口回退到文件记录，不能跳过失败项推进索引。
    const reads = keys.slice(0, limit).map(key => async () => {
        const value = await db.get(key);
        if (!value) throw new Error('Pending index operation unavailable');
        return { ...JSON.parse(value), id: key.slice(OPERATION_KEY_PREFIX.length) };
    });
    const operations = await promiseLimit(reads, 5);
    return { operations, isAll: keys.length <= limit };
}

/**
 * 应用添加操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyAddOperation(index, data) {
    const { fileId, metadata } = data;
    
    // 检查文件是否已存在
    const existingIndex = index.files.findIndex(file => file.id === fileId);
    
    const fileItem = {
        id: fileId,
        metadata: metadata || {}
    };
    
    if (existingIndex !== -1) {
        // 更新现有文件
        index.files[existingIndex] = fileItem;
        return { added: false, updated: true };
    } else {
        // 添加新文件
        insertFileInOrder(index.files, fileItem);
        return { added: true, updated: false };
    }
}

/**
 * 应用删除操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyRemoveOperation(index, data) {
    const { fileId } = data;
    const initialLength = index.files.length;
    index.files = index.files.filter(file => file.id !== fileId);
    return index.files.length < initialLength;
}

/**
 * 应用移动操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyMoveOperation(index, data) {
    const { originalFileId, newFileId, metadata } = data;
    
    const originalIndex = index.files.findIndex(file => file.id === originalFileId);
    if (originalIndex === -1) {
        return false; // 原文件不存在
    }
    
    // 更新文件ID和元数据
    index.files[originalIndex] = {
        id: newFileId,
        metadata: metadata || index.files[originalIndex].metadata
    };
    
    return true;
}

/**
 * 应用批量添加操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchAddOperation(index, data) {
    const { files, options } = data;
    const { skipExisting = false } = options || {};
    
    let addedCount = 0;
    let updatedCount = 0;
    
    // 创建现有文件ID的映射以提高查找效率
    const existingFilesMap = new Map();
    index.files.forEach((file, idx) => {
        existingFilesMap.set(file.id, idx);
    });
    
    for (const fileData of files) {
        const { fileId, metadata } = fileData;
        const fileItem = {
            id: fileId,
            metadata: metadata || {}
        };
        
        const existingIndex = existingFilesMap.get(fileId);
        
        if (existingIndex !== undefined) {
            if (!skipExisting) {
                // 更新现有文件
                index.files[existingIndex] = fileItem;
                updatedCount++;
            }
        } else {
            // 添加新文件
            insertFileInOrder(index.files, fileItem);
            // 更新映射
            index.files.forEach((file, idx) => {
                existingFilesMap.set(file.id, idx);
            });
            
            addedCount++;
        }
    }
    
    return { addedCount, updatedCount };
}

/**
 * 应用批量删除操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchRemoveOperation(index, data) {
    const { fileIds } = data;
    const fileIdSet = new Set(fileIds);
    const initialLength = index.files.length;
    
    index.files = index.files.filter(file => !fileIdSet.has(file.id));
    
    return initialLength - index.files.length;
}

/**
 * 应用批量移动操作
 * @param {Object} index - 索引对象
 * @param {Object} data - 操作数据
 */
function applyBatchMoveOperation(index, data) {
    const moves = new Map(data.operations.map(item => [item.originalFileId, item]));
    const targets = new Set(data.operations.map(item => item.newFileId));
    const files = [];
    for (const file of index.files) {
        const move = moves.get(file.id);
        if (move) {
            files.push({ id: move.newFileId, metadata: move.metadata || file.metadata });
            moves.delete(file.id);
        } else if (!targets.has(file.id)) {
            files.push(file);
        }
    }
    // 目录操作从数据库取文件，可能包含尚未进入索引的记录。
    for (const move of moves.values()) {
        if (move.metadata) insertFileInOrder(files, { id: move.newFileId, metadata: move.metadata });
    }
    index.files = files;
    return data.operations.length;
}

/**
 * 并发清理指定的原子操作记录
 * @param {Object} context - 上下文对象
 * @param {Array} operationIds - 要清理的操作ID数组
 * @param {number} concurrency - 并发数量，默认为10
 */
async function cleanupOperations(context, operationIds, concurrency = 10) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        if (operationIds.length && typeof db.deleteIndexOperations === 'function') {
            await db.deleteIndexOperations(operationIds);
            return { success: true, deletedCount: operationIds.length, errorCount: 0 };
        }
        console.log(`Cleaning up ${operationIds.length} processed operations with concurrency ${concurrency}...`);
        
        let deletedCount = 0;
        let errorCount = 0;
        
        // 创建删除任务数组
        const deleteTasks = operationIds.map(operationId => {
            const operationKey = OPERATION_KEY_PREFIX + operationId;
            return async () => {
                try {
                    await db.delete(operationKey);
                    deletedCount++;
                } catch (error) {
                    console.error(`Error deleting operation ${operationId}:`, error);
                    errorCount++;
                }
            };
        });
        
        // 使用并发控制执行删除操作
        await promiseLimit(deleteTasks, concurrency);

        console.log(`Successfully cleaned up ${deletedCount} operations, ${errorCount} operations failed.`);
        return {
            success: true,
            deletedCount: deletedCount,
            errorCount: errorCount,
        };

    } catch (error) {
        console.error('Error cleaning up operations:', error);
        return { success: false, deletedCount: 0, errorCount: operationIds.length };
    }
}

/**
 * 删除所有原子操作记录
 * @param {Object} context - 上下文对象，包含 env 和其他信息
 * @returns {Object} 删除结果 { success, deletedCount, errors?, totalFound? }
 */
export async function deleteAllOperations(context) {
    const { request, env } = context;
    const db = getDatabase(env);
    
    try {
        console.log('Starting to delete all atomic operations...');
        
        // 获取所有原子操作
        const allOperationIds = [];
        let cursor = null;
        let totalFound = 0;
        
        // 首先收集所有操作键
        while (true) {
            const response = await db.list({
                prefix: OPERATION_KEY_PREFIX,
                limit: KV_LIST_LIMIT,
                cursor: cursor
            });
            
            for (const item of response.keys) {
                allOperationIds.push(item.name.substring(OPERATION_KEY_PREFIX.length));
                totalFound++;
            }
            
            cursor = response.cursor;
            if (!cursor) break;
        }
        
        if (totalFound === 0) {
            console.log('No atomic operations found to delete');
            return {
                success: true,
                deletedCount: 0,
                totalFound: 0,
                message: 'No operations to delete'
            };
        }
        
        console.log(`Found ${totalFound} atomic operations to delete`);

        // 限制单次删除的数量
        const MAX_DELETE_BATCH = 40;
        const toDeleteOperationIds = allOperationIds.slice(0, MAX_DELETE_BATCH);
   
        // 批量删除原子操作
        const cleanupResult = await cleanupOperations(context, toDeleteOperationIds);

        // 剩余未删除的操作，调用 delete-operations API 进行递归删除
        if (allOperationIds.length > MAX_DELETE_BATCH || cleanupResult.errorCount > 0) {
            console.warn(`Too many operations (${allOperationIds.length}), only deleting first ${cleanupResult.deletedCount}. The remaining operations will be deleted in subsequent calls.`);
            // 复制请求头，用于鉴权
            const headers = new Headers(request.headers);

            const originUrl = new URL(request.url);
            const deleteUrl = `${originUrl.protocol}//${originUrl.host}/api/manage/list?action=delete-operations`
            
            await fetch(deleteUrl, {
                method: 'GET',
                headers: headers
            });

        } else {
            console.log(`Delete all operations completed`);
        }

    } catch (error) {
        console.error('Error deleting all operations:', error);
    }
}

/* ============= 工具函数 ============= */

/**
 * 获取索引（内部函数）
 * @param {Object} context - 上下文对象
 */
async function getIndex(context) {
    const { waitUntil } = context;
    try {
        // 首先尝试加载分块索引
        const index = await loadChunkedIndex(context);
        if (index.success) {
            return index;
        } else {
            // 如果加载失败，触发重建索引
            waitUntil(rebuildIndex(context));
        }
    } catch (error) {
        console.warn('Error reading index, creating new one:', error);
        waitUntil(rebuildIndex(context));
    }
    
    // 返回空的索引结构
    return {
        files: [],
        lastUpdated: Date.now(),
        totalCount: 0,
        lastOperationId: null,
        success: false,
    };
}

/**
 * 从文件路径提取目录（内部函数）
 * @param {string} filePath - 文件路径
 */
function extractDirectory(filePath) {
    const lastSlashIndex = filePath.lastIndexOf('/');
    if (lastSlashIndex === -1) {
        return ''; // 根目录
    }
    return filePath.substring(0, lastSlashIndex + 1); // 包含最后的斜杠
}

/**
 * 将扁平目录路径列表转换为嵌套树结构
 * @param {Array<string>} directories - 目录路径数组，如 ['photos/', 'photos/2024/', 'documents/']
 * @returns {Object} 树形结构 { name, path, children }
 * 
 * 示例输出：
 * {
 *   name: "/",
 *   path: "",
 *   children: [
 *     {
 *       name: "photos",
 *       path: "photos/",
 *       children: [
 *         { name: "2024", path: "photos/2024/", children: [] }
 *       ]
 *     },
 *     { name: "documents", path: "documents/", children: [] }
 *   ]
 * }
 */
function buildTree(directories) {
    // 创建根节点
    const root = {
        name: "/",
        path: "",
        children: []
    };

    // 如果没有目录，返回仅包含根节点的空树
    if (!directories || directories.length === 0) {
        return root;
    }

    // 使用 Map 存储已创建的节点，key 为路径
    const nodeMap = new Map();
    nodeMap.set("", root);

    // 对目录进行排序，确保父目录在子目录之前处理
    const sortedDirs = [...directories].sort();

    for (const dirPath of sortedDirs) {
        // 跳过空路径（根目录已创建）
        if (!dirPath) continue;

        // 规范化路径：确保以 / 结尾
        const normalizedPath = dirPath.endsWith('/') ? dirPath : dirPath + '/';

        // 如果节点已存在，跳过
        if (nodeMap.has(normalizedPath)) continue;

        // 分割路径获取各级目录名
        const parts = normalizedPath.split('/').filter(part => part !== '');

        // 逐级创建节点
        let currentPath = "";
        let parentNode = root;

        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            currentPath = currentPath + part + '/';

            // 检查当前路径的节点是否已存在
            if (nodeMap.has(currentPath)) {
                parentNode = nodeMap.get(currentPath);
            } else {
                // 创建新节点
                const newNode = {
                    name: part,
                    path: currentPath,
                    children: []
                };

                // 添加到父节点的 children 中
                parentNode.children.push(newNode);

                // 存储到 Map 中
                nodeMap.set(currentPath, newNode);

                // 更新父节点引用
                parentNode = newNode;
            }
        }
    }

    // 对每个节点的 children 按名称排序
    const sortChildren = (node) => {
        node.children.sort((a, b) => a.name.localeCompare(b.name));
        node.children.forEach(sortChildren);
    };
    sortChildren(root);

    return root;
}



/**
 * 将文件按时间戳倒序插入到已排序的数组中
 * @param {Array} sortedFiles - 已按时间戳倒序排序的文件数组
 * @param {Object} fileItem - 要插入的文件项
 */
function insertFileInOrder(sortedFiles, fileItem) {
    const fileTimestamp = fileItem.metadata.TimeStamp || 0;
    
    // 如果数组为空或新文件时间戳比第一个文件更新，直接插入到开头
    if (sortedFiles.length === 0 || fileTimestamp >= (sortedFiles[0].metadata.TimeStamp || 0)) {
        sortedFiles.unshift(fileItem);
        return;
    }
    
    // 如果新文件时间戳比最后一个文件更旧，直接添加到末尾
    if (fileTimestamp <= (sortedFiles[sortedFiles.length - 1].metadata.TimeStamp || 0)) {
        sortedFiles.push(fileItem);
        return;
    }
    
    // 使用二分查找找到正确的插入位置
    let left = 0;
    let right = sortedFiles.length;
    
    while (left < right) {
        const mid = Math.floor((left + right) / 2);
        const midTimestamp = sortedFiles[mid].metadata.TimeStamp || 0;
        
        if (fileTimestamp >= midTimestamp) {
            right = mid;
        } else {
            left = mid + 1;
        }
    }
    
    // 在找到的位置插入文件
    sortedFiles.splice(left, 0, fileItem);
}

/**
 * 并发控制工具函数 - 限制同时执行的Promise数量
 * @param {Array} tasks - 任务数组，每个任务是一个返回Promise的函数
 * @param {number} concurrency - 并发数量
 * @returns {Promise<Array>} 所有任务的结果数组
 */
async function promiseLimit(tasks, concurrency = BATCH_SIZE) {
    const results = [];
    const executing = [];
    
    for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        const promise = Promise.resolve().then(() => task()).then(result => {
            results[i] = result;
            return result;
        }).finally(() => {
            const index = executing.indexOf(promise);
            if (index >= 0) {
                executing.splice(index, 1);
            }
        });
        
        executing.push(promise);
        
        if (executing.length >= concurrency) {
            await Promise.race(executing);
        }
    }
    
    // 等待所有剩余的Promise完成
    await Promise.all(executing);
    return results;
}

/**
 * 保存分块索引到数据库
 * @param {Object} context - 上下文对象，包含 env
 * @param {Object} index - 完整的索引对象
 * @returns {Promise<boolean>} 是否保存成功
 */
async function saveChunkedIndex(context, index) {
    const { env } = context;
    const db = getDatabase(env);
    const chunkSize = getIndexChunkSize(env);
    
    try {
        const files = index.files || [];
        const chunks = [];
        
        // 将文件数组分块
        for (let i = 0; i < files.length; i += chunkSize) {
            const chunk = files.slice(i, i + chunkSize);
            chunks.push(chunk);
        }
        
        // 计算各渠道容量统计
        const channelStats = {};
        let totalSizeMB = 0;
        
        for (const file of files) {
            const channelName = file.metadata?.ChannelName;
            const fileSize = parseFloat(file.metadata?.FileSize) || 0;
            
            totalSizeMB += fileSize;
            
            if (channelName) {
                if (!channelStats[channelName]) {
                    channelStats[channelName] = { usedMB: 0, fileCount: 0 };
                }
                channelStats[channelName].usedMB += fileSize;
                channelStats[channelName].fileCount += 1;
            }
        }
        
        // 保存索引元数据（包含容量统计）
        const metadata = {
            lastUpdated: index.lastUpdated,
            totalCount: index.totalCount,
            totalSizeMB: Math.round(totalSizeMB * 100) / 100,
            channelStats,
            lastOperationId: index.lastOperationId,
            chunkCount: chunks.length,
            chunkSize: chunkSize
        };
        
        // 分块全部写入后再更新合并进度，写入失败时保留待处理操作。
        const savePromises = chunks.map((chunk, chunkId) => {
            const chunkKey = `${INDEX_KEY}_${chunkId}`;
            return db.put(chunkKey, JSON.stringify(chunk));
        });
        
        await Promise.all(savePromises);
        await db.put(INDEX_META_KEY, JSON.stringify(metadata));
        
        console.log(`Saved chunked index: ${chunks.length} chunks, ${files.length} total files, ${totalSizeMB.toFixed(2)} MB`);
        return true;
        
    } catch (error) {
        console.error('Error saving chunked index:', error);
        return false;
    }
}

/**
 * 从数据库加载分块索引
 * @param {Object} context - 上下文对象，包含 env
 * @returns {Promise<Object>} 完整的索引对象
 */
async function loadChunkedIndex(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        // 首先获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            throw new Error('Index metadata not found');
        }
        
        const metadata = JSON.parse(metadataStr);
        const files = [];
        
        // 并行加载所有分块
        const loadPromises = [];
        for (let chunkId = 0; chunkId < metadata.chunkCount; chunkId++) {
            const chunkKey = `${INDEX_KEY}_${chunkId}`;
            loadPromises.push(
                db.get(chunkKey).then(chunkStr => {
                    if (chunkStr) {
                        return JSON.parse(chunkStr);
                    }
                    return [];
                })
            );
        }
        
        const chunks = await Promise.all(loadPromises);
        
        // 合并所有分块
        chunks.forEach(chunk => {
            if (Array.isArray(chunk)) {
                files.push(...chunk);
            }
        });
        
        if (files.length !== metadata.totalCount) {
            throw new Error('Incomplete index chunks');
        }
        const index = {
            files,
            lastUpdated: metadata.lastUpdated,
            totalCount: metadata.totalCount,
            lastOperationId: metadata.lastOperationId,
            success: true
        };
        
        console.log(`Loaded chunked index: ${metadata.chunkCount} chunks, ${files.length} total files`);
        return index;
        
    } catch (error) {
        console.error('Error loading chunked index:', error);
        // 返回空的索引结构
        return {
            files: [],
            lastUpdated: Date.now(),
            totalCount: 0,
            lastOperationId: null,
            success: false,
        };
    }
}

/**
 * 清理分块索引
 * @param {Object} context - 上下文对象，包含 env
 * @param {boolean} onlyNonUsed - 是否仅清理未使用的分块索引，默认为 false
 * @returns {Promise<boolean>} 是否清理成功
 */
export async function clearChunkedIndex(context, onlyNonUsed = false) {
    const { env } = context;
    const db = getDatabase(env);
    
    try {
        console.log('Starting chunked index cleanup...');
        
        // 获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        let chunkCount = 0;
        
        if (metadataStr) {
            const metadata = JSON.parse(metadataStr);
            chunkCount = metadata.chunkCount || 0;

            if (!onlyNonUsed) {
                // 删除元数据
                await db.delete(INDEX_META_KEY).catch(() => {});
            }
        }

        // 删除分块
        const recordedChunks = []; // 现有的索引分块键
        let cursor = null;
        while (true) {
            const response = await db.list({
                prefix: INDEX_KEY,
                limit: KV_LIST_LIMIT,
                cursor: cursor
            });
            
            for (const item of response.keys) {
                recordedChunks.push(item.name);
            }

            cursor = response.cursor;
            if (!cursor) break;
        }

        const reservedChunks = [];
        if (onlyNonUsed) {
            // 如果仅清理未使用的分块索引，保留当前在使用的分块
            for (let chunkId = 0; chunkId < chunkCount; chunkId++) {
                reservedChunks.push(`${INDEX_KEY}_${chunkId}`);
            }
        }

        const deletePromises = [];
        for (let chunkKey of recordedChunks) {
            if (reservedChunks.includes(chunkKey) || !chunkKey.startsWith(INDEX_KEY + '_')) {
                // 保留的分块和非分块键不删除
                continue;
            }

            deletePromises.push(
                db.delete(chunkKey).catch(() => {})
            );
        }

        if (recordedChunks.includes(INDEX_KEY)) {
            deletePromises.push(
                db.delete(INDEX_KEY).catch(() => {})
            );
        }

        await Promise.all(deletePromises);
        
        console.log(`Chunked index cleanup completed. Attempted to delete ${chunkCount} chunks.`);
        return true;
        
    } catch (error) {
        console.error('Error during chunked index cleanup:', error);
        return false;
    }
}

/**
 * 获取索引的存储统计信息
 * @param {Object} context - 上下文对象，包含 env
 * @returns {Object} 存储统计信息
 */
export async function getIndexStorageStats(context) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        // 获取元数据
        const metadataStr = await db.get(INDEX_META_KEY);
        if (!metadataStr) {
            return {
                success: false,
                error: 'No chunked index metadata found',
                isChunked: false
            };
        }
        
        const metadata = JSON.parse(metadataStr);
        
        // 检查各个分块的存在情况
        const chunkChecks = [];
        for (let chunkId = 0; chunkId < metadata.chunkCount; chunkId++) {
            const chunkKey = `${INDEX_KEY}_${chunkId}`;
            chunkChecks.push(
                db.get(chunkKey).then(data => ({
                    chunkId,
                    exists: !!data,
                    size: data ? data.length : 0
                }))
            );
        }
        
        const chunkResults = await Promise.all(chunkChecks);
        
        const stats = {
            success: true,
            isChunked: true,
            metadata,
            chunks: chunkResults,
            totalChunks: metadata.chunkCount,
            existingChunks: chunkResults.filter(c => c.exists).length,
            totalSize: chunkResults.reduce((sum, c) => sum + c.size, 0)
        };
        
        return stats;
        
    } catch (error) {
        console.error('Error getting index storage stats:', error);
        return {
            success: false,
            error: error.message,
            isChunked: false
        };
    }
}



// 把一个目录路径逐级加入集合（确保父目录也被包含），与旧 getDirectoryTree 语义一致
function addDirectoryPath(directorySet, dirPath) {
    if (!dirPath) return;
    const normalizedDir = dirPath.endsWith('/') ? dirPath : dirPath + '/';
    const parts = normalizedDir.split('/').filter(part => part !== '');
    let currentPath = '';
    for (const part of parts) {
        currentPath = currentPath + part + '/';
        directorySet.add(currentPath);
    }
}

/**
 * 直接用 D1 SQL 取目录树（供 /api/directoryTree 用，避免全量解析索引）。
 * 旧路每次调用先 mergeOperationsToIndex（内部先全量 getIndex 解析约 10MB
 * 索引，即使没有挂起操作也不例外），再 getIndex 解析第二遍，免费版 10ms
 * CPU 必超。SQL 路只取去重后的 directory 列，行数与目录数同量级。
 * 语义对齐：只算 timestamp IS NOT NULL 的行（与索引重建跳过无 TimeStamp
 * 的行一致）；directory 列为空但 id 带路径的行按旧路 extractDirectory(id)
 * 兜底。文件行在上传时就写入 D1，所以不需要先合并挂起操作，新目录立即可见。
 * 仅 D1 可用；非 D1 返回 success:false，调用方回退到旧路。
 */
export async function getDirectoryTreeFromD1(context) {
    try {
        const { env } = context;
        const db = getDatabase(env);
        if (!db || typeof db.queryAll !== 'function') {
            return { success: false, error: 'D1 not available' };
        }
        const dirRows = await db.queryAll(
            "SELECT DISTINCT directory AS d FROM files " +
            "WHERE timestamp IS NOT NULL AND directory IS NOT NULL AND directory != ''");
        const directorySet = new Set();
        for (const row of dirRows) {
            addDirectoryPath(directorySet, row.d);
        }
        // Directory 元数据缺失但 id 本身带目录的行（旧路 extractDirectory 兜底）
        const orphanRows = await db.queryAll(
            "SELECT id FROM files WHERE timestamp IS NOT NULL " +
            "AND (directory IS NULL OR directory = '') AND id LIKE '%/%'");
        for (const row of orphanRows) {
            addDirectoryPath(directorySet, extractDirectory(row.id));
        }
        return { success: true, tree: buildTree(Array.from(directorySet)) };
    } catch (error) {
        console.error('Error getting directory tree from D1:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 从索引中提取目录树结构
 * @param {Object} context - 上下文对象
 * @returns {Object} 树形结构 { name, path, children }
 */
export async function getDirectoryTree(context) {
    // SQL 优先：只取去重目录列，不解析整个索引；D1 不可用时回退旧路
    const fromD1 = await getDirectoryTreeFromD1(context);
    if (fromD1.success) {
        return fromD1.tree;
    }

    // 回退旧路：合并挂起操作后读索引（用合并返回的索引，避免再解析一遍）
    const merged = await mergeOperationsToIndex(context);
    const index = merged.index ?? await getIndex(context);

    const directorySet = new Set();
    if (index.files && index.files.length > 0) {
        for (const file of index.files) {
            addDirectoryPath(directorySet, file.metadata?.Directory || extractDirectory(file.id));
        }
    }
    return buildTree(Array.from(directorySet));
}
