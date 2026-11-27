/**
 * agent-auth.controller.spec.ts — 守住「哪些接口公开、哪些必须登录」
 *
 * 这是签发会员登录凭据的入口：决定（同意 / 拒绝）与读取请求信息**必须**要求登录态，
 * 只有「发起请求」与「凭私钥领取」是公开的。装饰器写错一个（比如把 decide 标成 @Public）
 * 就等于任何人都能替别人同意授权，所以用元数据把这张表钉死。
 */
import { RequestMethod } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '@core/common/decorators/public.decorator';
import { AgentAuthController } from './agent-auth.controller';

// NestJS 路由装饰器写入的元数据键就是字面量 'path' / 'method'
// （@nestjs/common 根入口并不导出这两个常量，从那里导入会得到 undefined）
const PATH_KEY = 'path';
const METHOD_KEY = 'method';
const proto = AgentAuthController.prototype as any;
const isPublic = (handler: string) =>
  Reflect.getMetadata(IS_PUBLIC_KEY, proto[handler]) === true;
const route = (handler: string) => ({
  path: Reflect.getMetadata(PATH_KEY, proto[handler]),
  method: Reflect.getMetadata(METHOD_KEY, proto[handler]),
});

describe('AgentAuthController 路由与鉴权口径', () => {
  it('路由前缀：api/auth/agent（与登录 / 会员管理接口互不冲突）', () => {
    expect(Reflect.getMetadata(PATH_KEY, AgentAuthController)).toBe(
      'api/auth/agent',
    );
  });

  it('四个接口的路径与方法', () => {
    expect(route('request')).toEqual({ path: 'request', method: RequestMethod.POST });
    expect(route('info')).toEqual({ path: ':authId', method: RequestMethod.GET });
    expect(route('decide')).toEqual({ path: ':authId/decide', method: RequestMethod.POST });
    expect(route('token')).toEqual({ path: ':authId/token', method: RequestMethod.POST });
  });

  it('公开：发起请求、凭私钥领取（放行与否由用户在网页上决定；没有私钥只能得到 pending / not_found）', () => {
    expect(isPublic('request')).toBe(true);
    expect(isPublic('token')).toBe(true);
  });

  it('必须登录态：读取请求信息、同意 / 拒绝', () => {
    expect(isPublic('info')).toBe(false);
    expect(isPublic('decide')).toBe(false);
  });

  it('决定接口用的是登录态里的会员 id（不是请求体里的任何字段）', () => {
    // decide(authId, memberId, dto)：memberId 只能来自 @CurrentUser
    expect(proto.decide.length).toBe(3);
    const paramTypes: any[] = Reflect.getMetadata('design:paramtypes', proto, 'decide');
    // 第 3 个参数是 DTO（authId / memberId 是 string / number，按元数据顺序为 [String, Number, AgentAuthDecideDto]）
    expect(paramTypes[2]?.name).toBe('AgentAuthDecideDto');
  });
});
