import { Image, Tag } from 'antd'

/**
 * 生成结果图片预览。
 * - 默认：宽度固定（默认 160）、高度 auto 自然比例（与形象照/场景图一致），换行排列
 * - fill：一行铺满容器——每张 flex:1、宽度 100%、高度固定（保留兼容，当前无调用方）
 */
export default function ImageGrid(props: { images: string[]; assetIds?: string[]; width?: number; fill?: boolean }) {
  if (!props.images?.length) return null
  if (props.fill) {
    return (
      <div style={{ display: 'flex', gap: 8, width: '100%' }}>
        {props.images.map((url, i) => (
          <div key={url + i} style={{ flex: 1, minWidth: 0, textAlign: 'center' }}>
            <Image
              src={url}
              width="100%"
              height={200}
              style={{ objectFit: 'cover', borderRadius: 8 }}
            />
            <div><Tag style={{ marginTop: 4 }}>#{i + 1}</Tag></div>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {props.images.map((url, i) => (
        <div key={url + i} style={{ textAlign: 'center' }}>
          <Image src={url} width={props.width ?? 160} style={{ borderRadius: 8 }} />
          <div><Tag style={{ marginTop: 4 }}>#{i + 1}</Tag></div>
        </div>
      ))}
    </div>
  )
}
