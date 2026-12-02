/**
 * secret-mask.util.spec.ts — 日志凭据脱敏单测（2026-12-01）
 *
 * 覆盖：URL 查询串凭据 / JSON 文本凭据 / 已脱敏幂等 / 敏感头 / 循环引用 /
 * 提示词正文逐字不变 / OSS 时效签名地址不被动 / 入参不被修改
 */
import { maskSecretsDeep, maskSecretsInText } from './secret-mask.util';

describe('maskSecretsInText：URL 查询串里的凭据', () => {
  it('托管 ComfyUI 的请求地址：只掩码 api_key 的值，路径与其它参数原样', () => {
    const out = maskSecretsInText(
      'http://180.127.11.166:14282/view?api_key=sk-f83ff2f09ecc4407ba448dcf376d363d&filename=qwen.png&subfolder=shotlib&type=output',
    );
    expect(out).toBe(
      'http://180.127.11.166:14282/view?api_key=sk-f****363d&filename=qwen.png&subfolder=shotlib&type=output',
    );
    expect(out).not.toContain('f83ff2f09ecc4407ba448dcf376d');
  });

  it('基址自带凭据时（?api_key=xxx），& 形态同样处理；大小写与常见参数名都认', () => {
    expect(maskSecretsInText('http://h/system_stats?API_KEY=abcdefgh12345')).toBe('http://h/system_stats?API_KEY=abcd****2345');
    expect(maskSecretsInText('http://h/a?x=1&token=tokentoken1234&y=2')).toBe('http://h/a?x=1&token=toke****1234&y=2');
    expect(maskSecretsInText('http://h/a?x=1&key=ABCDEFGHIJKLMNOP&y=2')).toBe('http://h/a?x=1&key=ABCD****MNOP&y=2');
    expect(maskSecretsInText('http://h/a?access_token=short&y=2')).toBe('http://h/a?access_token=****&y=2'); // 短值整体掩码
  });

  it('OSS 时效签名地址不被动：Signature / OSSAccessKeyId / Expires 原样（api 日志是数据恢复的事实源）', () => {
    const url = 'https://bucket.oss-cn-hangzhou.aliyuncs.com/a/b.png?Expires=1796000000&OSSAccessKeyId=LTAI5tExample&Signature=abcDEF123%3D';
    expect(maskSecretsInText(url)).toBe(url);
  });

  it('幂等：已脱敏的地址再过一遍不变；空值 / 非字符串安全返回', () => {
    const once = maskSecretsInText('http://h/view?api_key=sk-f83ff2f09ecc4407ba448dcf376d363d&filename=a.png');
    expect(maskSecretsInText(once)).toBe(once);
    expect(maskSecretsInText('')).toBe('');
    expect(maskSecretsInText(undefined as any)).toBeUndefined();
  });

  it('提示词正文逐字不变：不含凭据形态的大段文本返回同一引用', () => {
    const prompt = '【分镜1 | 5s】中景固定，穆生蹲在炭盆前……\n'.repeat(2000) + '末尾提到「keyword=画面关键词」';
    expect(maskSecretsInText(prompt)).toBe(prompt);
  });
});

describe('maskSecretsInText：JSON 文本里的凭据', () => {
  it('# 片段里的凭据、JSON 字符串里再嵌一层 JSON 的凭据同样掩码（2026-12-01 复核补）', () => {
    expect(maskSecretsInText('http://h/a#api_key=sk-PLAIN1234567890')).toBe('http://h/a#api_key=sk-P****7890');
    const nested = '{"body":"{\\"api_key\\":\\"sk-PLAIN1234567890\\",\\"x\\":1}"}';
    const out = maskSecretsInText(nested);
    expect(out).not.toContain('PLAIN');
    expect(JSON.parse(out).body).toBe('{"api_key":"sk-P****7890","x":1}');
    // 嵌套层里的普通文本不动
    expect(maskSecretsInText('{"body":"{\\"model\\":\\"deepseek-v4-flash\\"}"}')).toBe('{"body":"{\\"model\\":\\"deepseek-v4-flash\\"}"}');
  });

  it('"api_key":"xxx" 形态掩码值；单独的 key 字段视为业务字段不动', () => {
    expect(maskSecretsInText('{"baseUrl":"http://h?api_key=sk-1234567890abcdef"}')).toBe(
      '{"baseUrl":"http://h?api_key=sk-1****cdef"}', // 查询串形态先命中
    );
    expect(maskSecretsInText('{"api_key": "sk-1234567890abcdef", "model": "x"}')).toBe(
      '{"api_key": "sk-1****cdef", "model": "x"}',
    );
    expect(maskSecretsInText('{"key": "节点里的业务字段-value", "x": 1}')).toBe('{"key": "节点里的业务字段-value", "x": 1}');
  });
});

describe('maskSecretsDeep：日志对象递归脱敏', () => {
  it('request.baseUrl / messages / 响应里的凭据地址被掩码，其它字段逐字保留，入参不被修改', () => {
    const request = {
      baseUrl: 'http://h/prompt?api_key=sk-f83ff2f09ecc4407ba448dcf376d363d',
      body: {
        model: 'deepseek-v4-flash',
        messages: [
          { role: 'system', content: '# 电影叙事·片段分镜生成\n……（很长）' },
          { role: 'user', content: '剧本：【片段节拍1】…' },
        ],
        nested: [{ deep: 'http://h/view?api_key=sk-aaaaaaaaaaaaaaaaaaaa' }],
      },
    };
    const response = { success: true, error: { message: 'fetch http://h/history?api_key=sk-bbbbbbbbbbbbbbbbbbbb failed' } };
    const frozen = JSON.parse(JSON.stringify({ request, response }));
    const out = maskSecretsDeep({ request, response }) as any;
    expect(out.request.baseUrl).toBe('http://h/prompt?api_key=sk-f****363d');
    expect(out.request.body.model).toBe('deepseek-v4-flash');
    expect(out.request.body.messages[0].content).toBe(request.body.messages[0].content);
    expect(out.request.body.messages[1].content).toBe(request.body.messages[1].content);
    expect(out.request.body.nested[0].deep).toBe('http://h/view?api_key=sk-a****aaaa');
    expect(out.response.success).toBe(true);
    expect(out.response.error.message).toBe('fetch http://h/history?api_key=sk-b****bbbb failed');
    // 入参不被修改（调用方后续还要用原对象发请求 / 返回结果）
    expect(JSON.stringify({ request, response })).toBe(JSON.stringify(frozen));
    // 无凭据的字符串返回同一引用（不为长文本制造副本）
    expect(out.request.body.messages[0].content).toBe(request.body.messages[0].content);
  });

  it('敏感头按键名掩码；已脱敏的 authorization 保持不变；普通头原样', () => {
    const out = maskSecretsDeep({
      headers: {
        Authorization: 'Bearer sk-live-1234567890',
        'Content-Type': 'application/json',
        'X-Api-Key': 'abcdefghijklmnop',
        Cookie: 'session=abcdefghij; a=1',
      },
    }) as any;
    expect(out.headers.Authorization).toBe('Bear****7890');
    expect(out.headers['Content-Type']).toBe('application/json');
    expect(out.headers['X-Api-Key']).toBe('abcd****mnop');
    expect(out.headers.Cookie).toBe('****'); // 整体掩码：后半段可能还有别的会话值
    const already = { Authorization: 'Bear****6047' };
    expect((maskSecretsDeep(already) as any).headers).toBeUndefined(); // 顶层没有 headers 键
    expect((maskSecretsDeep(already) as any).Authorization).toBe('Bear****6047');
  });

  it('循环引用不栈溢出；Date / Buffer / Map / 类实例 / 数组子类 / null / 数字 / 布尔原样（序列化形态不变）', () => {
    const a: any = { name: 'a', url: 'http://h?api_key=sk-cccccccccccccccc' };
    a.self = a;
    const out = maskSecretsDeep(a) as any;
    expect(out.url).toBe('http://h?api_key=sk-c****cccc');
    expect(out.self).toBeDefined();
    const date = new Date(0);
    const buf = Buffer.from('x');
    const scalar = maskSecretsDeep({ d: date, b: buf, n: null, i: 3, f: false, u: undefined }) as any;
    expect(scalar.d).toBe(date);
    expect(scalar.b).toBe(buf);
    expect(scalar.n).toBeNull();
    expect(scalar.i).toBe(3);
    expect(scalar.f).toBe(false);
    expect(scalar.u).toBeUndefined();
    expect(maskSecretsDeep(null)).toBeNull();
    expect(maskSecretsDeep('x')).toBe('x');
    // 序列化形态与不脱敏时逐字相同（Date 仍是 ISO 串、Buffer 仍是 {type,data}、Map 仍是 {}、类实例仍带字段）
    const classed = new (class Foo { bar = 'x'; baz = 1 })();
    const typed = new Uint8Array([1, 2, 3]);
    const map = new Map([['k', 'v']]);
    const src = { d: date, b: buf, m: map, c: classed, t: typed, url: 'http://h?api_key=sk-dddddddddddddddd' };
    const expectJson = JSON.stringify({ ...src, url: 'http://h?api_key=sk-d****dddd' });
    expect(JSON.parse(JSON.stringify(maskSecretsDeep(src)))).toEqual(JSON.parse(expectJson));
    expect(JSON.stringify(maskSecretsDeep(src)).indexOf('"d":"1970-01-01T00:00:00.000Z"')).toBeGreaterThan(0);
  });

  it('own 键 __proto__ / constructor 不丢、不改原型、不污染全局（上游 JSON.parse 的响应可能带这种键）', () => {
    const evil = JSON.parse('{"__proto__":{"polluted":1},"constructor":"x","url":"http://h?api_key=sk-eeeeeeeeeeeeeeeeee","ok":1}');
    const out = maskSecretsDeep(evil) as any;
    // 期望值同样用 JSON.parse 构造：对象字面量里的 `__proto__:` 是设置原型的语法，不会生成 own 键
    const expected = JSON.parse('{"__proto__":{"polluted":1},"constructor":"x","url":"http://h?api_key=sk-e****eeee","ok":1}');
    expect(JSON.parse(JSON.stringify(out))).toEqual(expected); // 键还在、值已掩码
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype); // 原型没被换成上游给的值
    expect(({} as any).polluted).toBeUndefined(); // 全局原型未被污染
    expect(Object.keys(out).sort()).toEqual(['__proto__', 'constructor', 'ok', 'url']);
  });
});
