/**
 * 队列 handler 的会员配置上下文包装(类装饰器)
 *
 * 用法:在 @Processor 类上加一行 @ProcessorsInMemberEnv(),类的全部 @Process
 * handler(现有 21 个与将来新增的)自动获得「按 job.data.memberId 重建会员配置
 * 上下文」的能力——handler 内经 getMemberEnvValue() 读到的就是该会员的覆盖表。
 *
 * 为什么必须是类定义时的包装:@nestjs/bull 的 BullExplorer 在 onModuleInit 用
 * instance[key].bind(instance) 捕获 handler,并把元数据(队列名/并发)从方法函数
 * 对象上读取——运行时再包就来不及了。所以这里在类定义时遍历原型方法,找到带
 * BULL_MODULE_QUEUE_PROCESS 元数据的方法,替换为包装函数,并把原函数的全部
 * own metadata 复制到包装函数上(否则 explorer 找不到 @Process 注册信息)。
 *
 * memberId 来源:22 个入队点里 21 个在 job.data.memberId,generate-image 在
 * job.data.request.memberId → 两种位置都兜住。
 *
 * 非 SaaS 模式 / 无 memberId:直通原函数(零开销、零行为变化)。
 */
import 'reflect-metadata';

import {
  isSaasMode,
  loadMemberEnvValues,
  runWithMemberEnv,
} from './member-env.context';

/** 与 @nestjs/bull bull.constants 的 BULL_MODULE_QUEUE_PROCESS 同值(11.x 锁定) */
const BULL_QUEUE_PROCESS_METADATA = 'bull:module_queue_process';

/** 包装后的标记(单测断言用) */
const WRAPPED_FLAG = '__memberEnvWrapped';

type JobLike = { data?: { memberId?: unknown; request?: { memberId?: unknown } } };
type ProcessorFn = (this: unknown, job: JobLike, ...rest: unknown[]) => unknown;

function extractMemberId(job: JobLike): number | null {
  const raw = job?.data?.memberId ?? job?.data?.request?.memberId;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function wrapProcessorHandler(original: ProcessorFn): ProcessorFn {
  const wrapped = async function (this: unknown, job: JobLike, ...rest: unknown[]) {
    const memberId = extractMemberId(job);
    // 非 SaaS / 无 memberId(历史残留 job 等)→ env 口径直通,零行为变化
    if (!isSaasMode() || memberId === null) {
      return original.apply(this, [job, ...rest]);
    }
    const values = await loadMemberEnvValues(memberId);
    return runWithMemberEnv({ memberId, values }, () =>
      original.apply(this, [job, ...rest]),
    );
  } as ProcessorFn;
  (wrapped as unknown as Record<string, unknown>)[WRAPPED_FLAG] = true;
  return wrapped;
}

/**
 * 类装饰器:遍历原型上带 bull @Process 元数据的方法并替换为包装函数。
 * 注意:必须加在 @Processor 类上(不是各 handler 方法上),一次覆盖全部。
 */
export function ProcessorsInMemberEnv(): ClassDecorator {
  return ((target: Function) => {
    const prototype = target.prototype as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(prototype)) {
      if (key === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
      const original = descriptor?.value;
      if (typeof original !== 'function') continue;
      // 只有带 bull @Process 元数据的方法才包装(@Process 元数据就在函数对象上)
      const processMetadata = Reflect.getMetadata(
        BULL_QUEUE_PROCESS_METADATA,
        original as object,
      );
      if (processMetadata === undefined) continue;

      const wrapped = wrapProcessorHandler(original as ProcessorFn);
      // 复制原函数的全部 own metadata(bull 注册信息/其他装饰器)到包装函数
      for (const metadataKey of Reflect.getOwnMetadataKeys(original as object)) {
        Reflect.defineMetadata(
          metadataKey,
          Reflect.getOwnMetadata(metadataKey, original as object),
          wrapped as object,
        );
      }
      Object.defineProperty(prototype, key, {
        ...descriptor,
        value: wrapped,
      });
    }
  }) as ClassDecorator;
}

/** 单测/调试用:判断方法是否已被本装饰器包装 */
export function isMemberEnvWrapped(fn: unknown): boolean {
  return (
    typeof fn === 'function' &&
    (fn as unknown as Record<string, unknown>)[WRAPPED_FLAG] === true
  );
}
