import { Image, Space, Tag } from 'antd'

/** 生成结果图片预览网格（点击可放大） */
export default function ImageGrid(props: { images: string[]; assetIds?: string[]; height?: number }) {
  if (!props.images?.length) return null
  return (
    <Space wrap>
      {props.images.map((url, i) => (
        <div key={url + i} style={{ textAlign: 'center' }}>
          <Image src={url} width={140} height={props.height ?? 180} style={{ objectFit: 'cover', borderRadius: 8 }} />
          <div><Tag style={{ marginTop: 4 }}>#{i + 1}</Tag></div>
        </div>
      ))}
    </Space>
  )
}
