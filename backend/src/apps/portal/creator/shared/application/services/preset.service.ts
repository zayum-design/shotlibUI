import { Injectable, NotFoundException } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';

/**
 * 预设文件服务
 * 统一读取本地 JSON 预设/模板文件（兼容 src 和 dist 路径）
 */
@Injectable()
export class PresetService {
  /**
   * 读取预设文件
   * @param category 分类目录（advertisement, mv, music 等）
   * @param fileName 文件名
   * @returns 解析后的 JSON 数据
   */
  async readPresetFile(category: string, fileName: string): Promise<any> {
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      category,
      fileName,
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      category,
      fileName,
    );
    const filePath = fsSync.existsSync(distPath) ? distPath : srcPath;

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(content);
    } catch {
      throw new NotFoundException(`预设文件不存在: ${category}/${fileName}`);
    }
  }

  /**
   * 获取预设选项（按类型）
   * @param category 分类目录
   * @param type 预设类型
   * @param validTypes 有效的预设类型列表
   * @returns 解析后的 JSON 数据
   */
  async getPresets(
    category: string,
    type: string,
    validTypes: string[],
  ): Promise<any> {
    if (!validTypes.includes(type)) {
      throw new NotFoundException(`预设类型不存在: ${type}`);
    }
    const fileName = `${type}-options.json`;
    return this.readPresetFile(category, fileName);
  }

  /**
   * 获取提示词模板
   * @param category 分类目录
   * @returns 解析后的 JSON 数据
   */
  async getPromptTemplates(category: string): Promise<any> {
    return this.readPresetFile(category, 'prompt-templates.json');
  }

  /**
   * 读取随机提示词
   * @param category 分类目录
   * @param fileName 提示词文件名
   * @returns 随机一条提示词
   */
  async getRandomPrompt(category: string, fileName: string): Promise<string> {
    const data = await this.readPresetFile(category, fileName);
    if (Array.isArray(data) && data.length > 0) {
      const randomIndex = Math.floor(Math.random() * data.length);
      return data[randomIndex];
    }
    throw new NotFoundException(
      `提示词文件格式不正确: ${category}/${fileName}`,
    );
  }
}
