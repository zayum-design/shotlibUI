import { HttpException, HttpStatus, ArgumentsHost } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';
import { Response } from 'express';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  const createMockHost = (): ArgumentsHost => {
    return {
      switchToHttp: () => ({
        getResponse: () => mockResponse as Response,
        getRequest: () => ({}),
      }),
    } as ArgumentsHost;
  };

  beforeEach(() => {
    filter = new HttpExceptionFilter();
    mockJson = jest.fn().mockReturnThis();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });
    mockResponse = {
      status: mockStatus,
      json: mockJson,
    };
  });

  afterEach(() => {
    delete process.env.NODE_ENV;
  });

  describe('HttpException 处理', () => {
    it('应正确处理 HttpException 并返回状态码', () => {
      const exception = new HttpException('Forbidden', HttpStatus.FORBIDDEN);
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockStatus).toHaveBeenCalledWith(403);
      expect(mockJson).toHaveBeenCalledWith({
        code: 403,
        message: 'Forbidden',
        data: null,
      });
    });

    it('应正确解析 HttpException 的响应对象', () => {
      const exception = new HttpException(
        { message: '自定义错误', code: 4001 },
        HttpStatus.BAD_REQUEST,
      );
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith({
        code: 4001,
        message: '自定义错误',
        data: null,
      });
    });
  });

  describe('生产环境错误脱敏', () => {
    it('生产环境下非 HttpException 应返回通用错误信息', () => {
      process.env.NODE_ENV = 'production';
      const exception = new Error(
        '数据库连接失败: password=secret123 at /app/db/conn.ts:42',
      );
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({
        code: 500,
        message: '系统繁忙，请稍后再试',
        data: null,
      });
    });

    it('开发环境下非 HttpException 应返回详细错误信息', () => {
      process.env.NODE_ENV = 'development';
      const exception = new Error('数据库连接失败');
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({
        code: 500,
        message: '数据库连接失败',
        data: null,
      });
    });
  });

  describe('body-parser 超限错误（entity.too.large）', () => {
    it('应返回 413 与明确提示，而非兜底 500「系统繁忙」', () => {
      process.env.NODE_ENV = 'production';
      // 模拟 body-parser 抛出的 PayloadTooLargeError
      const exception = Object.assign(new Error('request entity too large'), {
        type: 'entity.too.large',
      });
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockStatus).toHaveBeenCalledWith(413);
      expect(mockJson).toHaveBeenCalledWith({
        code: 413,
        message: '请求体过大，请减少导出数据量后重试',
        data: null,
      });
    });
  });

  describe('未定义 NODE_ENV 时的默认行为', () => {
    it('未设置 NODE_ENV 时视为生产环境，应脱敏错误信息', () => {
      delete process.env.NODE_ENV;
      const exception = new Error('内部路径泄露: /app/config/secrets.yml');
      const host = createMockHost();

      filter.catch(exception, host);

      expect(mockJson).toHaveBeenCalledWith({
        code: 500,
        message: '系统繁忙，请稍后再试',
        data: null,
      });
    });
  });
});
