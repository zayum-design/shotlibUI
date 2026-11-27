import { Injectable } from '@nestjs/common';
import { AssetIoService } from './asset-io.service';
import { InstantAssetProcessorService } from './asset-processors/instant-asset-processor.service';
import { DramaAssetProcessorService } from './asset-processors/drama-asset-processor.service';

/**
 * 资产处理器服务 (Facade)
 *
 * 历史上，本类承担了所有领域（MV/广告/即时/音乐/短剧）的资产下载、保存、URL 替换逻辑。
 * 重构为 Facade 后：通用 IO 能力下沉到 {@link AssetIoService}；每个领域抽取到独立的 Service。
 * 本 Facade 保留原类名以维持向后兼容，将方法委托给对应子 Service。
 */
@Injectable()
export class AssetProcessorService {
  constructor(
    private readonly io: AssetIoService,
    private readonly instant: InstantAssetProcessorService,
    private readonly drama: DramaAssetProcessorService,
  ) {}

  // ==== 通用 IO 委托 ====
  ensureDirectoryExists = (dirPath: string) =>
    this.io.ensureDirectoryExists(dirPath);
  chineseToPinyin = (chinese: string) => this.io.chineseToPinyin(chinese);
  downloadFile = (fileUrl: string, targetPath: string) =>
    this.io.downloadFile(fileUrl, targetPath);
  saveBase64File = (dataUrl: string, targetPath: string) =>
    this.io.saveBase64File(dataUrl, targetPath);
  splitAudioFile = (
    inputPath: string,
    outputPath: string,
    start: number,
    duration: number,
  ) => this.io.splitAudioFile(inputPath, outputPath, start, duration);
  generateLrcContent = (
    alignedWords: Array<{ word: string; startS: number }>,
  ) => this.io.generateLrcContent(alignedWords);

  // ==== 领域委托 ====

  processInstantAssets = ((
    ...args: Parameters<InstantAssetProcessorService['processInstantAssets']>
  ) =>
    this.instant.processInstantAssets(
      ...args,
    )) as InstantAssetProcessorService['processInstantAssets'];


  processDramaCharacters = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaCharacters']>
  ) =>
    this.drama.processDramaCharacters(
      ...args,
    )) as DramaAssetProcessorService['processDramaCharacters'];

  processDramaScenes = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaScenes']>
  ) =>
    this.drama.processDramaScenes(
      ...args,
    )) as DramaAssetProcessorService['processDramaScenes'];

  processDramaProps = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaProps']>
  ) =>
    this.drama.processDramaProps(
      ...args,
    )) as DramaAssetProcessorService['processDramaProps'];

  processDramaEpisodes = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaEpisodes']>
  ) =>
    this.drama.processDramaEpisodes(
      ...args,
    )) as DramaAssetProcessorService['processDramaEpisodes'];

  processDramaMergedVideos = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaMergedVideos']>
  ) =>
    this.drama.processDramaMergedVideos(
      ...args,
    )) as DramaAssetProcessorService['processDramaMergedVideos'];

  processDramaAudioAssets = ((
    ...args: Parameters<DramaAssetProcessorService['processDramaAudioAssets']>
  ) =>
    this.drama.processDramaAudioAssets(
      ...args,
    )) as DramaAssetProcessorService['processDramaAudioAssets'];
}
