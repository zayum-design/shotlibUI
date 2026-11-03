import { useMemo } from 'react'
import { Image, Typography } from 'antd'
import { usePilotStore } from '@/persistence/projectStore'

/**
 * 视频提示词可视化渲染（只读，参照 creator VisualPromptEditor 的展示形态）。
 * 把提示词中的引用标记替换为「图片+名字」pill：
 * - 【角色:姓名】/【场景:名称】/【形象照:名称】/【道具:名称】（后端片段模板形态）
 * - @<role ...>名</role>、#<scene ...>名</scene>、@<portrait ...>名</portrait>（creator 编辑形态）
 * - 角色:名 等裸标记（无方括号，开源模板实际产物）
 * - 角色名-服装照（形象照名引用，如「李艾艾-素裙出行照」）
 * 全局清理 `:undefined` 模板残迹。图片按名字回查 store。
 */

type Token =
  | { kind: 'text'; text: string }
  | { kind: 'pill'; label: string; url?: string }

/** 标记正则：长形态在前防截断；支持「实体:」前缀+标签组合（如 角色:@<role…>名</role>）；
 * 裸标记「实体:名」名字到空白/标点为止（放最后，避免抢前缀+标签的组合匹配） */
const MARKER_RE =
  /(?:(?:角色|形象照|场景|道具):)?@<role(?:\s+[^>]*)?>[\s\S]*?<\/role>|(?:(?:角色|形象照|场景|道具):)?[@#]<scene(?:\s+[^>]*)?>[\s\S]*?<\/scene>|(?:(?:角色|形象照|场景|道具):)?@<portrait(?:\s+[^>]*)?>[\s\S]*?<\/portrait>|【(?:角色|形象照|场景|道具):[^】]+】|(?:角色|形象照|场景|道具):[^\s，。；：、（）()【】<>]+/g

/** 形象照名引用：`角色名-xxx照`（名字可含中文/字母/数字/·/连字符，结尾必须是「照」） */
const PORTRAIT_NAME_RE = /([一-龥A-Za-z0-9·]+-[一-龥A-Za-z0-9·]+照)/g

type EntityKind = '角色' | '形象照' | '场景' | '道具'

function parseMarker(raw: string): { label: string; name: string; entity: EntityKind } | null {
  let m = raw.match(/【(角色|形象照|场景|道具):([^】]+)】/)
  if (m) return { label: `${m[1]}:${m[2]}`, name: m[2], entity: m[1] as EntityKind }
  m = raw.match(/^([@#])<(\w+)(?:\s[^>]*)?>([\s\S]*?)<\/\2>$/)
  if (m) {
    const name = m[3].replace(/<[^>]+>/g, '').trim()
    const entity: EntityKind | null =
      m[2] === 'role' ? '角色' : m[2] === 'scene' ? '场景' : m[2] === 'portrait' ? '形象照' : null
    if (entity && name) return { label: `${entity}:${name}`, name, entity }
  }
  // 裸标记：角色:名 / 形象照:名 / 场景:名 / 道具:名（模板实际产物，无方括号）
  m = raw.match(/^(角色|形象照|场景|道具):(.+)$/)
  if (m) return { label: `${m[1]}:${m[2]}`, name: m[2], entity: m[1] as EntityKind }
  return null
}

/** 清理模板残迹：悬空的 :undefined（标签属性缺失/形象照引用损坏后的产物） */
const cleanText = (t: string) => t.replace(/:undefined/g, '')

export default function PromptDisplay({ prompt }: { prompt: string }) {
  const characters = usePilotStore((s) => s.characters)
  const scenes = usePilotStore((s) => s.scenes)
  const props = usePilotStore((s) => s.props)

  const tokens = useMemo<Token[]>(() => {
    if (!prompt) return []

    /** 形象照名 → URL 索引（creator 命名法：角色名-服装照） */
    const portraitByName = new Map<string, string>()
    for (const c of characters) {
      for (const img of c.fullBodyImages ?? []) {
        if (img.name && img.imageUrl && !portraitByName.has(img.name)) portraitByName.set(img.name, img.imageUrl)
      }
    }

    const resolveUrl = (entity: EntityKind, name: string): string | undefined => {
      if (entity === '角色') {
        const c = characters.find((x) => x.name === name)
        return c?.avatarImages?.[c.currentAvatarIndex || 0]?.imageUrl ?? c?.avatarImages?.[0]?.imageUrl
      }
      if (entity === '形象照') return portraitByName.get(name)
      if (entity === '场景') return scenes.find((x) => x.name === name)?.imageUrls?.[0]
      if (entity === '道具') return props.find((x) => x.name === name)?.imageUrls?.[0]
      return undefined
    }

    const out: Token[] = []
    let last = 0
    // 第一遍：标记 pill 化
    for (const match of prompt.matchAll(MARKER_RE)) {
      const idx = match.index ?? 0
      if (idx > last) out.push({ kind: 'text', text: prompt.slice(last, idx) })
      const parsed = parseMarker(match[0])
      out.push(
        parsed
          ? { kind: 'pill', label: parsed.label, url: resolveUrl(parsed.entity, parsed.name) }
          : { kind: 'text', text: match[0] },
      )
      last = idx + match[0].length
    }
    if (last < prompt.length) out.push({ kind: 'text', text: prompt.slice(last) })

    // 第二遍：text  token 内的形象照名引用 pill 化 + 清理 :undefined
    const final: Token[] = []
    for (const t of out) {
      if (t.kind !== 'text') {
        final.push(t)
        continue
      }
      let textLast = 0
      let hit = false
      for (const m of t.text.matchAll(PORTRAIT_NAME_RE)) {
        const name = m[1]
        const url = portraitByName.get(name)
        if (!url) continue // 不认识的「xx照」保持文本
        const idx = m.index ?? 0
        if (idx > textLast) final.push({ kind: 'text', text: cleanText(t.text.slice(textLast, idx)) })
        final.push({ kind: 'pill', label: `形象照:${name}`, url })
        textLast = idx + name.length
        hit = true
      }
      if (hit) {
        if (textLast < t.text.length) final.push({ kind: 'text', text: cleanText(t.text.slice(textLast)) })
      } else {
        final.push({ kind: 'text', text: cleanText(t.text) })
      }
    }
    return final
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt, characters, scenes, props])

  return (
    <div style={{ lineHeight: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {tokens.map((t, i) =>
        t.kind === 'text' ? (
          <span key={i}>{t.text}</span>
        ) : (
          <span
            key={i}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '0 8px',
              margin: '0 2px',
              borderRadius: 12,
              border: '1px solid #d4b106',
              background: '#fffbe6',
              lineHeight: '22px',
              verticalAlign: 'middle',
            }}
          >
            {t.url ? (
              <Image src={t.url} width={20} height={20} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: null }} />
            ) : null}
            <Typography.Text style={{ fontSize: 13, color: '#ad6800' }}>{t.label}</Typography.Text>
          </span>
        ),
      )}
    </div>
  )
}
