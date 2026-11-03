import { Avatar, Card, Col, Row, Space, Tag, Typography } from 'antd'
import { TeamOutlined, UserOutlined } from '@ant-design/icons'

/**
 * 关系网可视化展示（只读，参照 creator RelationshipNetworkDisplay 的信息架构）。
 * 数据结构：{ name, description, relationships: [{ id, fromCharacterName, toCharacterName, relationship, description, intensity }] }
 * 按角色分组，每卡列出该角色的全部关系：类型彩色 Tag + 方向箭头 + 对方名 + 描述 + 强度条。
 */

/** 关系类型配色（对照 creator relationshipConfig 的语义色） */
const REL_COLORS: Record<string, string> = {
  '恋人': 'magenta',
  '夫妻': 'purple',
  '父母子女': 'orange',
  '兄弟姐妹': 'gold',
  '朋友': 'green',
  '同事': 'blue',
  '上下级': 'geekblue',
  '恋人未满': 'volcano',
  '对手': 'red',
  '陌生人': 'default',
}
const relColor = (t: string) => REL_COLORS[t] ?? 'default'

interface RelItem {
  id?: string
  fromCharacterName?: string
  toCharacterName?: string
  relationship?: string
  description?: string
  intensity?: number
}

function IntensityBars({ intensity, color }: { intensity?: number; color: string }) {
  const filled = Math.ceil((intensity ?? 0) / 2)
  return (
    <Space size={2}>
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          style={{
            display: 'inline-block',
            width: 12,
            height: 5,
            borderRadius: 3,
            background: i <= filled ? (INTENSITY_COLORS[color] ?? '#1677ff') : '#d9d9d9',
          }}
        />
      ))}
    </Space>
  )
}
const INTENSITY_COLORS: Record<string, string> = {
  magenta: '#eb2f96', purple: '#722ed1', orange: '#fa8c16', gold: '#d48806',
  green: '#52c41a', blue: '#1677ff', geekblue: '#2f54eb', volcano: '#fa541c',
  red: '#f5222d', default: '#8c8c8c',
}

export default function RelationshipNetworkDisplay({ network }: { network: any }) {
  const relationships: RelItem[] = network?.relationships ?? []
  if (relationships.length === 0) return null

  // 涉及的全部角色（保持出现顺序去重）
  const allCharacters = Array.from(new Set([
    ...relationships.map((r) => r.fromCharacterName).filter(Boolean),
    ...relationships.map((r) => r.toCharacterName).filter(Boolean),
  ])) as string[]

  // 关系类型统计
  const typeCount: Record<string, number> = {}
  for (const r of relationships) {
    const t = r.relationship ?? '未知'
    typeCount[t] = (typeCount[t] ?? 0) + 1
  }

  return (
    <div>
      {/* 头部：名称 + 总数 */}
      <Space style={{ marginBottom: 12 }}>
        <TeamOutlined style={{ color: '#722ed1' }} />
        <Typography.Text strong style={{ fontSize: 16 }}>{network?.name ?? '人物关系网'}</Typography.Text>
        <Typography.Text type="secondary">（{relationships.length} 条关系）</Typography.Text>
      </Space>

      {/* 关系类型统计 chips */}
      <div style={{ marginBottom: 12 }}>
        <Space wrap size={4}>
          {Object.entries(typeCount).map(([type, count]) => (
            <Tag key={type} color={relColor(type)}>{type} × {count}</Tag>
          ))}
        </Space>
      </div>

      {/* 描述 */}
      {network?.description && (
        <Typography.Paragraph type="secondary">{network.description}</Typography.Paragraph>
      )}

      {/* 角色关系卡网格 */}
      <Row gutter={[12, 12]}>
        {allCharacters.map((name) => {
          const rels = relationships.filter(
            (r) => r.fromCharacterName === name || r.toCharacterName === name,
          )
          return (
            <Col xs={24} sm={12} lg={8} xxl={6} key={name}>
              <Card
                size="small"
                title={
                  <Space>
                    <Avatar size={28} icon={<UserOutlined />} style={{ background: '#722ed1' }} />
                    <span>{name}</span>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{rels.length} 条关系</Typography.Text>
                  </Space>
                }
              >
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  {rels.map((rel, i) => {
                    const other = rel.fromCharacterName === name ? rel.toCharacterName : rel.fromCharacterName
                    const outgoing = rel.fromCharacterName === name
                    const color = relColor(rel.relationship ?? '')
                    return (
                      <div
                        key={rel.id ?? i}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 8,
                          border: `1px solid ${INTENSITY_COLORS[color] ?? '#d9d9d9'}55`,
                          background: `${INTENSITY_COLORS[color] ?? '#8c8c8c'}0d`,
                        }}
                      >
                        <Space size={4}>
                          <Tag color={color} style={{ marginRight: 0 }}>{rel.relationship}</Tag>
                          <Typography.Text type="secondary">{outgoing ? '→' : '←'}</Typography.Text>
                          <Typography.Text>{other}</Typography.Text>
                        </Space>
                        {rel.description && (
                          <Typography.Paragraph
                            type="secondary"
                            style={{ fontSize: 12, margin: '4px 0 0' }}
                            ellipsis={{ rows: 2, tooltip: rel.description }}
                          >
                            {rel.description}
                          </Typography.Paragraph>
                        )}
                        <Space size={4} style={{ marginTop: rel.description ? 4 : 6 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>强度</Typography.Text>
                          <IntensityBars intensity={rel.intensity} color={color} />
                        </Space>
                      </div>
                    )
                  })}
                </Space>
              </Card>
            </Col>
          )
        })}
      </Row>
    </div>
  )
}
