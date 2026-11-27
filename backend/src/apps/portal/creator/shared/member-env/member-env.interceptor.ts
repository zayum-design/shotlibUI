/**
 * HTTP 请求的会员配置上下文拦截器
 *
 * SaaS 模式下把「当前会员的覆盖表」挂进 AsyncLocalStorage,handler 及其下游
 * (适配器/转存/IR 等)经 getMemberEnvValue() 读到的即是该会员的值。
 *
 * 关键实现细节:
 * - 守卫先于拦截器执行,request.user 已就绪(@CurrentUser 同源)
 * - controller handler 在 Observable 被订阅时才执行(不是 next.handle() 调用时),
 *   所以必须在 runWithMemberEnv **内部**订阅 next.handle()(defer + mergeMap 保证
 *   订阅动作发生在取到覆盖表之后,且整个订阅链路都在 ALS 作用域内)
 * - 非 SaaS / 无登录态(@Public 接口):零开销直通,env 口径与现状一致
 */
import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable, Subscription, from, mergeMap } from 'rxjs';
import { isSaasMode, runWithMemberEnv } from './member-env.context';
import { MemberEnvStoreService } from './member-env-store.service';

@Injectable()
export class MemberEnvInterceptor implements NestInterceptor {
  constructor(private readonly store: MemberEnvStoreService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!isSaasMode()) return next.handle();

    const request = context.switchToHttp().getRequest();
    const memberId = request?.user?.id;
    if (typeof memberId !== 'number' || !Number.isFinite(memberId)) {
      return next.handle();
    }

    const store = this.store;
    // 先异步取覆盖表,再在 ALS 作用域内订阅下游(handler 执行期间上下文全程有效)
    return from(store.getValues(memberId)).pipe(
      mergeMap(
        (values) =>
          new Observable<unknown>((subscriber) => {
            let inner: Subscription | undefined;
            runWithMemberEnv({ memberId, values }, () => {
              inner = next.handle().subscribe(subscriber);
            });
            // 转发取消,避免响应中断后下游(生成任务等)继续执行
            return () => inner?.unsubscribe();
          }),
      ),
    );
  }
}
