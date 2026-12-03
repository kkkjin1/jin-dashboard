// Quick Memo(TiptapEditor.tsx)와 생각스케치(SketchTextEditor.tsx)가 공유하는 Tiptap
// 편집기 코어 — extension 구성 + 레거시 콘텐츠 로딩 + 중첩 리스트 backspace/delete
// 보정. 두 에디터가 동일한 문서 스키마/Markdown input rule을 쓰도록 이 모듈만 참조한다.
import { Extension, InputRule, mergeAttributes, wrappingInputRule } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { AllSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { Slice, type Node as PMNode, type Mark as PMMark } from '@tiptap/pm/model'
import { canJoin } from '@tiptap/pm/transform'
import StarterKit from '@tiptap/starter-kit'
import Italic from '@tiptap/extension-italic'
import HorizontalRule from '@tiptap/extension-horizontal-rule'
import Blockquote from '@tiptap/extension-blockquote'
import OrderedList from '@tiptap/extension-ordered-list'
import { Color, TextStyle } from '@tiptap/extension-text-style'
import Highlight from '@tiptap/extension-highlight'
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details'
import { ArrowShortcuts } from '@/lib/arrowShortcuts'
import { collapseEmptyParagraphs } from '@/lib/htmlCleanup'

// ── 레거시 콘텐츠(구버전 순수 텍스트 표기) → HTML 변환 ────────────────────────

const COLOR_MAP: Record<string, string> = {
  red: '#EF4444', blue: '#3B82F6', green: '#22C55E',
  orange: '#F97316', purple: '#A855F7', gray: '#9CA3AF',
}

// 예전 형식은 순수 텍스트라 "A<B", "R&R" 같은 글자를 태그·엔티티로 읽히지 않게 먼저 이스케이프한다
// (서식 표기 **, __, !!, ==, ~~, {color}는 이 문자들을 안 쓰므로 영향 없음)
function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function inlineToHtml(text: string): string {
  let s = escapeHtml(text)
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/__(.+?)__/g, '<u>$1</u>')
  s = s.replace(/!!(.+?)!!/g, '<span style="color:#EF4444">$1</span>')
  s = s.replace(/==(.+?)==/g, '<mark style="background:rgba(250,204,21,0.35);border-radius:2px;padding:0 2px">$1</mark>')
  s = s.replace(/~~(.+?)~~/g, '<s>$1</s>')
  for (const [name, hex] of Object.entries(COLOR_MAP)) {
    s = s.replace(new RegExp(`\\{${name}\\}(.+?)\\{\\/${name}\\}`, 'g'), `<span style="color:${hex}">$1</span>`)
  }
  return s
}

const NUM_RE  = /^(\d+)\.\s+(.*)$/
const PAR_RE  = /^(\d+)\)\s+(.*)$/
const KOR_RE  = /^([가나다라마바사아자차카타파하])[.)]\s*(.*)$/
const BULL_RE = /^[-*▪●■]\s+(.*)$/
const SUBB_RE = /^[▫○□]\s+(.*)$/

type LegacyKind = 'ol1' | 'ol2' | 'ul3' | 'ul4' | 'h1' | 'h2' | 'h3' | 'quote' | 'blank' | 'text'
// n: 원문에 적힌 번호(1. / 1) / 가.=1) — 번호 목록만
interface LegacyLine { kind: LegacyKind; body: string; n?: number }

const KOR_ORDER = '가나다라마바사아자차카타파하'

function parseLegacyLine(raw: string): LegacyLine {
  const t = raw.trimStart()
  const num  = t.match(NUM_RE)
  const par  = t.match(PAR_RE)
  const kor  = t.match(KOR_RE)
  const bull = t.match(BULL_RE)
  const subb = t.match(SUBB_RE)
  if (num)  return { kind: 'ol1',   body: num[2], n: Number(num[1]) }
  if (par)  return { kind: 'ol2',   body: par[2], n: Number(par[1]) }
  if (kor)  return { kind: 'ol2',   body: kor[2], n: KOR_ORDER.indexOf(kor[1]) + 1 }
  if (bull) return { kind: 'ul3',   body: bull[1] }
  if (subb) return { kind: 'ul4',   body: subb[1] }
  if (t.startsWith('# '))   return { kind: 'h1',    body: t.slice(2) }
  if (t.startsWith('## '))  return { kind: 'h2',    body: t.slice(3) }
  if (t.startsWith('### ')) return { kind: 'h3',    body: t.slice(4) }
  if (t.startsWith('> '))   return { kind: 'quote', body: t.slice(2) }
  if (t === '')             return { kind: 'blank',  body: '' }
  return { kind: 'text', body: t }
}

// 원문 번호를 지킨다 — 설명 줄·빈 줄로 끊긴 "2."가 새 목록 "1."로 보이지 않도록 start를 단다.
// --ol-start는 CustomOrderedList.renderHTML과 같은 형태(저장된 HTML을 읽기 화면 CSS 카운터가 그대로 쓴다)
// 목록 항목 글자도 에디터가 저장하는 형태(<li><p>…</p>)로 낸다 — 읽기 화면 줄 표시(data-vblk)가 문단 단위라서
// 변환 결과를 그대로 저장해도 목록 줄에 Alt+Q/W를 붙일 수 있다
function olOpen(start = 1): string {
  return `<ol${start !== 1 ? ` start="${start}"` : ''} style="--ol-start:${start - 1}">`
}

// 예전 형식 원문에서 legacyToHtml 결과에 남아야 할 글자만(목록·제목 표기와 서식 기호 제외, 공백 제거) —
// 변환 결과의 textContent와 같아야 글자가 빠지지 않은 것
export function legacyPlainText(text: string): string {
  return text.split('\n').map(raw => {
    let s = parseLegacyLine(raw).body
    s = s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/!!(.+?)!!/g, '$1')
      .replace(/==(.+?)==/g, '$1').replace(/~~(.+?)~~/g, '$1')
    for (const name of Object.keys(COLOR_MAP)) s = s.replace(new RegExp(`\\{${name}\\}(.+?)\\{\\/${name}\\}`, 'g'), '$1')
    return s
  }).join('').replace(/\s+/g, '')
}

// Convert old custom markdown → HTML for Tiptap loading
// Hierarchy: 1. → 1) / 가. → • → ○
export function legacyToHtml(text: string): string {
  if (!text) return '<p></p>'
  if (text.trimStart().startsWith('<')) return collapseEmptyParagraphs(text)

  // 연달아 여러 줄이 비어있어도 빈 <p>는 1개만 생성되도록 미리 합친다
  const normalized = text.replace(/\n{3,}/g, '\n\n')
  const parsed: LegacyLine[] = normalized.split('\n').map(parseLegacyLine)

  let html = ''
  let i = 0

  while (i < parsed.length) {
    const item = parsed[i]

    if (item.kind === 'ol1') {
      // 번호가 이어지지 않으면(1. 다음 3.) 목록을 끊고 바깥 루프가 새 start로 다시 연다
      let expect = item.n ?? 1
      html += olOpen(expect)
      while (i < parsed.length && ['ol1', 'ol2', 'ul3', 'ul4'].includes(parsed[i].kind)) {
        if (parsed[i].kind === 'ol1') {
          if (parsed[i].n !== expect) break
          expect++
          html += `<li><p>${inlineToHtml(parsed[i].body)}</p>`
          i++
          // Collect sub-items belonging to this ol1 item (하위 번호가 끊기면 새 start로 다시 연다)
          while (i < parsed.length && parsed[i].kind === 'ol2') {
            let expect2 = parsed[i].n ?? 1
            html += olOpen(expect2)
            while (i < parsed.length && parsed[i].kind === 'ol2' && parsed[i].n === expect2) {
              expect2++
              html += `<li><p>${inlineToHtml(parsed[i].body)}</p>`
              i++
              if (i < parsed.length && parsed[i].kind === 'ul3') {
                html += '<ul>'
                while (i < parsed.length && (parsed[i].kind === 'ul3' || parsed[i].kind === 'ul4')) {
                  if (parsed[i].kind === 'ul3') {
                    html += `<li><p>${inlineToHtml(parsed[i].body)}</p>`
                    i++
                    if (i < parsed.length && parsed[i].kind === 'ul4') {
                      html += '<ul>'
                      while (i < parsed.length && parsed[i].kind === 'ul4') {
                        html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
                        i++
                      }
                      html += '</ul>'
                    }
                    html += '</li>'
                  } else { break }
                }
                html += '</ul>'
              }
              html += '</li>'
            }
            html += '</ol>'
          }
          if (i < parsed.length && parsed[i].kind === 'ul3') {
            html += '<ul>'
            while (i < parsed.length && (parsed[i].kind === 'ul3' || parsed[i].kind === 'ul4')) {
              if (parsed[i].kind === 'ul3') {
                html += `<li><p>${inlineToHtml(parsed[i].body)}</p>`
                i++
                if (i < parsed.length && parsed[i].kind === 'ul4') {
                  html += '<ul>'
                  while (i < parsed.length && parsed[i].kind === 'ul4') {
                    html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
                    i++
                  }
                  html += '</ul>'
                }
                html += '</li>'
              } else { break }
            }
            html += '</ul>'
          }
          html += '</li>'
        } else {
          // ol2/ul3/ul4 without preceding ol1 — treat as standalone within this ol
          html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
          i++
        }
      }
      html += '</ol>'
    } else if (item.kind === 'ol2') {
      let expect = item.n ?? 1
      html += olOpen(expect)
      while (i < parsed.length && parsed[i].kind === 'ol2' && parsed[i].n === expect) {
        expect++
        html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
        i++
      }
      html += '</ol>'
    } else if (item.kind === 'ul3') {
      html += '<ul>'
      while (i < parsed.length && (parsed[i].kind === 'ul3' || parsed[i].kind === 'ul4')) {
        if (parsed[i].kind === 'ul3') {
          html += `<li><p>${inlineToHtml(parsed[i].body)}</p>`
          i++
          if (i < parsed.length && parsed[i].kind === 'ul4') {
            html += '<ul>'
            while (i < parsed.length && parsed[i].kind === 'ul4') {
              html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
              i++
            }
            html += '</ul>'
          }
          html += '</li>'
        } else { break }
      }
      html += '</ul>'
    } else if (item.kind === 'ul4') {
      html += '<ul>'
      while (i < parsed.length && parsed[i].kind === 'ul4') {
        html += `<li><p>${inlineToHtml(parsed[i].body)}</p></li>`
        i++
      }
      html += '</ul>'
    } else if (item.kind === 'h1') { html += `<h1>${inlineToHtml(item.body)}</h1>`; i++
    } else if (item.kind === 'h2') { html += `<h2>${inlineToHtml(item.body)}</h2>`; i++
    } else if (item.kind === 'h3') { html += `<h3>${inlineToHtml(item.body)}</h3>`; i++
    } else if (item.kind === 'quote') { html += `<p><strong>${inlineToHtml(item.body)}</strong></p>`; i++
    } else if (item.kind === 'blank') { html += '<p></p>'; i++
    } else { html += `<p>${inlineToHtml(item.body)}</p>`; i++ }
  }

  return html || '<p></p>'
}

// ── 공용 확장 구성 ────────────────────────────────────────────────────────────

// list-style:none + CSS counter로 4단계(1. → 1) → • → ○) 넘버링을 직접 그리다 보니
// counter-reset이 항상 0에서 시작해서, "2."를 입력해 만든 ol의 start="2"가 화면엔
// 반영 안 되고 무조건 1부터 보이는 문제가 있었다 — start를 --ol-start CSS 변수로도
// 내보내서 globals.css의 counter-reset이 그 값에서 이어가도록 한다.
export const CustomOrderedList = OrderedList.extend({
  renderHTML({ HTMLAttributes }) {
    const { start, type, ...rest } = HTMLAttributes
    const attrs = mergeAttributes(this.options.HTMLAttributes, rest)
    // --ol-start는 CSS 커스텀 프로퍼티라 상속된다 — start===1이라고 style을 안 쓰면
    // 조상 <ol>이 설정해둔 --ol-start를 그대로 물려받아 카운터가 엉뚱한 값에서 시작한다
    // (예: start=2인 리스트 밑에 새로 생긴 start=1 하위 리스트가 "1)" 대신 "2)"로 보임).
    // start값과 무관하게 항상 자기 자신에 명시해서 상속을 차단한다.
    attrs.style = `--ol-start:${start - 1}`
    if (start !== 1) {
      attrs.start = start
    }
    if (type && type !== '1') attrs.type = type
    return ['ol', attrs, 0]
  },
  // 기본 규칙은 "4. " 입력 시 위쪽 목록과만 합친다 — 공백 줄로 갈라진 뒤 "1."이 된 줄을
  // Backspace로 빼고 "4. "로 다시 달면 그 줄만 4번 목록이 되고, 바로 아래 붙은 원래 목록
  // (start=1)은 따로 남아 5로 이어지지 않았다(2026-10-30 제보). 새 목록 바로 아래에 붙은
  // 번호 목록이 있으면 합쳐서 아래 항목들이 새 번호를 이어받게 한다.
  addInputRules() {
    // 번호 목록 "첫 항목" 맨 앞에서 "4. "를 치면 그 목록 번호를 4부터로 바꾼다(2026-11-18 제보).
    // 공백 줄로 갈라져 "1."이 된 줄의 글자만 지우고 "4. "를 치면, 기본 규칙은 목록 안이라 동작하지
    // 않아 "1. 4. …"처럼 글자로 남고 아래 항목도 2로 남았다. 첫 항목에서만 받는다 — 중간 항목은
    // 위아래 번호와 어긋나 어느 쪽을 맞출지 애매하므로 기존대로 글자로 둔다.
    const renumberFirstItem = new InputRule({
      find: /^(\d+)\.\s$/,
      handler: ({ state, range, match }) => {
        const $from = state.doc.resolve(range.from)
        if ($from.parent.type.name !== 'paragraph' || $from.depth < 3 || range.from !== $from.start()) return null
        const liDepth = $from.depth - 1
        const list = $from.node(liDepth - 1)
        if ($from.node(liDepth).type.name !== 'listItem' || list.type.name !== this.name) return null
        if ($from.index(liDepth) !== 0 || $from.index(liDepth - 1) !== 0) return null
        const n = parseInt(match[1], 10)
        if (!Number.isFinite(n) || n < 1) return null
        state.tr.delete(range.from, range.to)
        state.tr.setNodeMarkup($from.before(liDepth - 1), undefined, { ...list.attrs, start: n })
      },
    })
    return [renumberFirstItem, ...(this.parent?.() ?? []).map(rule => new InputRule({
      find: rule.find,
      handler: props => {
        const res = rule.handler(props)
        if (res === null) return res
        const { tr } = props.state
        const { $from } = tr.selection
        let d = $from.depth
        while (d > 0 && $from.node(d).type.name !== this.name) d--
        if (d === 0) return res
        const after = $from.after(d)
        const next = tr.doc.resolve(after).nodeAfter
        if (next?.type.name === this.name && (!next.attrs.type || next.attrs.type === '1') && canJoin(tr.doc, after)) {
          tr.join(after)
        }
        return res
      },
    }))]
  },
})

// Details nodeView는 open=true로 생성될 때 setTimeout으로 열림 class를 "토글"하는데, 그 전에
// update()가 먼저 와서(setToValue:true) 이미 열어두면 timeout이 도로 닫아버려 open=true인데
// 내용이 숨겨진 상태가 된다("> 제목" 입력 직후 Enter가 토글 밖으로 빠지는 증상). 라이브러리
// timeout 뒤에 한 번 더 update(현재 노드)를 호출해 문서의 open 값으로 재동기화한다(멱등).
const SyncedDetails = Details.extend({
  addNodeView() {
    const factory = this.parent?.()
    if (!factory) return null
    return props => {
      const view = factory(props)
      const origUpdate = view.update?.bind(view)
      if (!origUpdate) return view
      let current = props.node
      view.update = (node, ...rest) => {
        const ok = origUpdate(node, ...rest)
        if (ok) current = node
        return ok
      }
      setTimeout(() => origUpdate(current, [], props.innerDecorations))
      return view
    }
  },
  // 토글 제목(summary)은 text*만 허용 — 일반 붙여넣기는 <p> 단위라 제목에 못 들어가고 내용 칸으로
  // 밀려 빈 줄과 함께 들어갔다(Ctrl+Shift+V만 정상). 제목 안 붙여넣기는 글자(마크 유지)만 꺼내
  // 한 줄로 이어 붙인다 — 여러 줄이면 공백으로 잇는다.
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: new PluginKey('detailsSummaryPaste'),
        props: {
          handlePaste(view, _event, slice) {
            const { $from, $to } = view.state.selection
            const summaryType = view.state.schema.nodes.detailsSummary
            if ($from.parent.type !== summaryType || !$from.sameParent($to)) return false
            const texts: PMNode[] = []
            let prevBlock = false
            slice.content.descendants(node => {
              if (node.isText) { texts.push(node); prevBlock = false; return false }
              if (node.isBlock && texts.length > 0 && !prevBlock) {
                texts.push(view.state.schema.text(' '))
                prevBlock = true
              }
              return true
            })
            while (texts.length && texts[texts.length - 1].text === ' ') texts.pop()
            const tr = view.state.tr.replaceWith($from.pos, $to.pos, texts)
            view.dispatch(tr.scrollIntoView())
            return true
          },
        },
      }),
    ]
  },
})

// ── 1on1 질문/답변 구분 ───────────────────────────────────────────────────────
// 질문인 줄(문단·제목·토글 제목)에 data-qa="q" 속성을 단다. 표시가 없는 줄은 바로 위 질문의 답변.
// 속성 스키마는 모든 에디터에 등록한다 — 다른 화면 에디터가 같은 HTML을 열어도 속성이 벗겨진 채
// autosave되지 않도록(토글 스키마와 같은 이유). 지정 단축키/버튼은 1on1 화면(QaShortcut)에서만.
export const QaAttribute = Extension.create({
  name: 'qaAttribute',
  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading', 'detailsSummary'],
      attributes: {
        qa: {
          default: null,
          // Enter로 줄을 나누면 새 줄은 일반(답변) 줄 — 질문 표시가 따라 내려오지 않게
          keepOnSplit: false,
          parseHTML: el => el.getAttribute('data-qa'),
          renderHTML: attrs => (attrs.qa ? { 'data-qa': attrs.qa } : {}),
        },
      },
    }]
  },
})

const QA_TYPES = ['paragraph', 'heading', 'detailsSummary']

export function isQuestionAtSelection(editor: Editor): boolean {
  const { $from } = editor.state.selection
  return QA_TYPES.includes($from.parent.type.name) && $from.parent.attrs.qa === 'q'
}

// 선택 범위(커서만 있으면 그 줄)의 줄들을 질문 ↔ 일반으로 뒤집는다. 모두 질문이면 해제, 아니면 전부 질문.
export function toggleQuestionAtSelection(editor: Editor): boolean {
  const { state } = editor
  const { $from, from, to, empty } = state.selection
  const blocks: { pos: number; node: PMNode }[] = []
  if (empty) {
    if (QA_TYPES.includes($from.parent.type.name)) blocks.push({ pos: $from.before(), node: $from.parent })
  } else {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (QA_TYPES.includes(node.type.name)) blocks.push({ pos, node })
    })
  }
  if (blocks.length === 0) return false
  const allQ = blocks.every(b => b.node.attrs.qa === 'q')
  const tr = state.tr
  for (const b of blocks) tr.setNodeMarkup(b.pos, undefined, { ...b.node.attrs, qa: allQ ? null : 'q' })
  editor.view.dispatch(tr)
  return true
}

export const QaShortcut = Extension.create({
  name: 'qaShortcut',
  addKeyboardShortcuts() {
    return { 'Mod-Alt-q': () => toggleQuestionAtSelection(this.editor) }
  },
  // 줄 맨 앞에서 "Q. " (q도 됨)을 치면 그 글자는 지우고 질문 줄로 바꾼다 — Q 배지는 CSS가 그린다.
  // 바로 Backspace를 누르면 Tiptap 기본 undoInputRule로 "Q. " 글자 상태로 되돌아간다.
  addInputRules() {
    return [
      new InputRule({
        find: /^[Qq]\.\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from)
          const node = $from.parent
          if (!QA_TYPES.includes(node.type.name) || node.attrs.qa === 'q') return null
          const { tr } = state
          tr.delete(range.from, range.to)
          tr.setNodeMarkup($from.before(), undefined, { ...node.attrs, qa: 'q' })   // 블록 시작 위치는 삭제로 안 밀림
        },
      }),
    ]
  },
})

// ── 경영진 의견 표시 ──────────────────────────────────────────────────────────
// 경영진 발언인 줄(문단·제목·토글 제목)에 data-voice="CEO|CSO"와 발언 ID(data-voice-id)를 단다.
// 의견은 원래 기록 위치(회의록·안건·세부task 메모·퀵메모)에 그대로 두고 표시만 HTML에 남긴다 —
// 의사결정 탭이 이 표시를 모아 본다. 발언 ID는 회의록 HTML이 안건으로 복사돼도 같은 발언임을
// 알아보기 위한 불투명한 랜덤 값. 스키마는 QaAttribute와 같은 이유로 모든 에디터에 등록하고,
// 지정 단축키(Alt+3/Alt+4)·버튼은 TiptapEditor의 enableVoice 화면에서만.
export const VOICE_TARGETS = ['CEO', 'CSO'] as const
export type VoiceTarget = typeof VOICE_TARGETS[number]
const VOICE_TYPES = ['paragraph', 'heading', 'detailsSummary']

function isVoiceTarget(v: unknown): v is VoiceTarget {
  return VOICE_TARGETS.includes(v as VoiceTarget)
}

export function newVoiceId(): string {
  const c = globalThis.crypto
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, '').slice(0, 16)
  return Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
}

function voiceIdCounts(doc: PMNode): Map<string, number> {
  const counts = new Map<string, number>()
  doc.descendants(node => {
    if (!node.isTextblock) return true
    const id = node.attrs.voiceId as string | null
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
    return false
  })
  return counts
}

// 이번 트랜잭션들이 바꾼 범위(최종 문서 좌표)
function changedRanges(trs: readonly Transaction[]): [number, number][] {
  const ranges: [number, number][] = []
  trs.forEach((tr, t) => {
    tr.mapping.maps.forEach((map, i) => {
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        let s = newStart, e = newEnd
        for (let j = i + 1; j < tr.mapping.maps.length; j++) { s = tr.mapping.maps[j].map(s, -1); e = tr.mapping.maps[j].map(e, 1) }
        for (let k = t + 1; k < trs.length; k++) { s = trs[k].mapping.map(s, -1); e = trs[k].mapping.map(e, 1) }
        ranges.push([s, e])
      })
    })
  })
  return ranges
}

// Enter로 표시된 줄을 나누면 ProseMirror는 줄 중간/맨 앞에서 나눌 때 두 블록에 속성을 모두 복사한다
// (keepOnSplit:false는 줄 끝에서 나눌 때만 적용). 그래서 "이번 편집으로 같은 발언 ID 블록 수가 늘었고,
// 늘어난 두 블록이 바로 붙어 있으며 그 경계가 이번에 바뀐 범위 안"일 때만 분할로 보고 새로 생긴 쪽만
// 해제한다 — 맨 앞에서 Enter(빈 줄이 위에 생김)면 위 빈 줄을, 그 외에는 아래 새 줄을.
// 붙여넣기·끌어놓기·실행취소/다시실행은 건드리지 않는다(복사본의 ID 보존, 기록 재생 그대로).
const voiceSplitGuard = new Plugin({
  key: new PluginKey('voiceSplitGuard'),
  appendTransaction(trs, oldState, state) {
    if (!trs.some(tr => tr.docChanged)) return null
    if (trs.some(tr => tr.getMeta('paste') || tr.getMeta('uiEvent') === 'paste' || tr.getMeta('uiEvent') === 'drop' || tr.getMeta('history$'))) return null
    const before = voiceIdCounts(oldState.doc)
    const blocks: { pos: number; node: PMNode }[] = []
    const byId = new Map<string, number[]>()
    state.doc.descendants((node, pos) => {
      if (!node.isTextblock) return true
      const id = node.attrs.voiceId as string | null
      if (id) byId.set(id, [...(byId.get(id) ?? []), blocks.length])
      blocks.push({ pos, node })
      return false
    })
    const ranges = changedRanges(trs)
    const touches = (from: number, to: number) => ranges.some(([s, e]) => s <= to && e >= from)
    const clearAt: number[] = []
    for (const [id, idx] of byId) {
      let extra = idx.length - Math.max(before.get(id) ?? 0, 1)
      for (let k = idx.length - 1; k > 0 && extra > 0; k--) {
        const a = idx[k - 1], b = idx[k]
        if (b !== a + 1) continue
        const A = blocks[a], B = blocks[b]
        if (!touches(A.pos + A.node.nodeSize, B.pos)) continue
        clearAt.push(A.node.content.size === 0 && B.node.content.size > 0 ? A.pos : B.pos)
        extra--
      }
    }
    if (clearAt.length === 0) return null
    const tr = state.tr
    for (const pos of clearAt) {
      const node = tr.doc.nodeAt(pos)
      if (node) tr.setNodeMarkup(pos, undefined, { ...node.attrs, voice: null, voiceId: null, voiceAt: null })
    }
    return tr
  },
})

// 붙여넣기 — 외부(=data-pm-slice 없는) HTML은 첫/끝 블록이 "열린" 채로 들어와 붙여넣는 위치의 문단에
// 합쳐지고, 합쳐질 때 붙여넣은 블록의 속성은 버려진다(TiptapEditor 복사 핸들러가 클립보드 HTML을 DOM
// 조각으로 덮어써서 앱 안 복사도 여기에 해당). 표시된 블록이 가장자리에 있을 때만 그쪽을 닫아 독립 블록으로
// 넣는다 — 기존 문단은 자기 표시·ID를 그대로 유지하고, 붙여넣은 발언도 자기 표시·ID를 유지. 표시 없는
// 붙여넣기는 기존 동작 그대로.
function closeVoiceEdges(slice: Slice): Slice {
  const edgeHasVoice = (fromStart: boolean) => {
    const depth = fromStart ? slice.openStart : slice.openEnd
    let node = fromStart ? slice.content.firstChild : slice.content.lastChild
    for (let d = 1; node && d < depth; d++) node = fromStart ? node.firstChild : node.lastChild
    return !!node && node.isTextblock && isVoiceTarget(node.attrs.voice)
  }
  const closeStart = slice.openStart > 0 && edgeHasVoice(true)
  const closeEnd = slice.openEnd > 0 && edgeHasVoice(false)
  if (!closeStart && !closeEnd) return slice
  return new Slice(slice.content, closeStart ? 0 : slice.openStart, closeEnd ? 0 : slice.openEnd)
}

// 끝을 닫은 블록 붙여넣기는 ProseMirror 기본값대로 커서가 "다음 줄 맨 앞"에 놓인다 — 이어서 타이핑하면
// 아래 줄에 들어가므로, 이 경우에만 커서를 붙여넣은 블록 끝으로 돌려놓는다(일반 붙여넣기와 같은 위치).
let closedPasteEnd = false
const voicePasteGuard = new Plugin({
  key: new PluginKey('voicePasteGuard'),
  props: {
    transformPasted: slice => {
      const out = closeVoiceEdges(slice)
      closedPasteEnd = slice.openEnd > 0 && out.openEnd === 0
      return out
    },
  },
  appendTransaction(trs, _oldState, state) {
    if (!closedPasteEnd || !trs.some(tr => tr.getMeta('paste') || tr.getMeta('uiEvent') === 'paste')) return null
    closedPasteEnd = false
    const { $from, empty } = state.selection
    if (!empty || $from.parentOffset !== 0 || $from.depth === 0) return null
    const sel = Selection.near(state.doc.resolve($from.before()), -1)
    return sel.from < $from.pos ? state.tr.setSelection(sel) : null
  },
})

export const VoiceAttribute = Extension.create({
  name: 'voiceAttribute',
  addGlobalAttributes() {
    return [{
      types: VOICE_TYPES,
      attributes: {
        voice: {
          default: null,
          keepOnSplit: false,
          parseHTML: el => { const v = el.getAttribute('data-voice'); return isVoiceTarget(v) ? v : null },
          renderHTML: attrs => (attrs.voice ? { 'data-voice': attrs.voice } : {}),
        },
        voiceId: {
          default: null,
          keepOnSplit: false,
          parseHTML: el => (isVoiceTarget(el.getAttribute('data-voice')) ? el.getAttribute('data-voice-id') : null),
          renderHTML: attrs => (attrs.voice && attrs.voiceId ? { 'data-voice-id': attrs.voiceId } : {}),
        },
        // 표시일(YYYY-MM-DD) — 처음 표시한 날. 실제 발언일이 아니라 "표시한 날"이라 의사결정 탭에서 구분해 보여준다.
        voiceAt: {
          default: null,
          keepOnSplit: false,
          parseHTML: el => (isVoiceTarget(el.getAttribute('data-voice')) ? el.getAttribute('data-voice-at') : null),
          renderHTML: attrs => (attrs.voice && attrs.voiceAt ? { 'data-voice-at': attrs.voiceAt } : {}),
        },
      },
    }]
  },
  addProseMirrorPlugins() {
    return [voiceSplitGuard, voicePasteGuard]
  },
})

// ── 세로선 줄 표시(Alt+3, 2026-11-24) ── 고른 줄 하나하나에 data-quote="1"을 단다(문서 구조는 그대로).
// 처음엔 blockquote로 감쌌는데, 목록에서는 항목·하위 항목을 통째로 감싸 고르지 않은 줄까지 묶였다(제보) → 경영진 의견처럼 줄 속성으로.
// 연달아 세로선을 켠 줄 묶음 — 문서 순서로 이어진 줄(사이에 세로선 없는 줄이 끼면 끊김). 순수 계산(테스트용)
export function quoteRuns(doc: PMNode): number[][] {
  const runs: number[][] = []
  let cur: number[] | null = null
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    if (node.attrs.quoteLine) { if (!cur) { cur = []; runs.push(cur) } cur.push(pos) }
    else cur = null
    return false
  })
  return runs
}

// 편집기 위 세로선 층(2026-11-24 "줄마다 따로 그린 선이 아니라 하나로"): 묶음마다 첫 줄 위~마지막 줄 아래를 잇는 선 1개.
// 층은 문서 맨 앞 위젯(편집 불가·클릭 통과)으로 두고, 문서가 바뀌거나 크기가 바뀌면 위치를 다시 잰다.
// 가로 위치 = 묶음 안 가장 왼쪽(목록 줄이면 번호·불릿 기호 자리 맨 왼쪽 = --qoff 만큼 더 왼쪽)
const quoteBarKey = new PluginKey('quoteBars')
function drawQuoteBars(view: EditorView, layer: HTMLElement) {
  const host = view.dom as HTMLElement
  const hr = host.getBoundingClientRect()
  const ox = hr.left + host.clientLeft - host.scrollLeft, oy = hr.top + host.clientTop - host.scrollTop
  const bars: string[] = []
  for (const run of quoteRuns(view.state.doc)) {
    let top = Infinity, bottom = -Infinity, left = Infinity
    for (const pos of run) {
      const el = view.nodeDOM(pos) as HTMLElement | null
      if (!el || !el.getBoundingClientRect) continue
      const r = el.getBoundingClientRect()
      if (!r.height) continue
      top = Math.min(top, r.top); bottom = Math.max(bottom, r.bottom)
      const li = el.parentElement?.tagName === 'LI' ? el.parentElement : null
      const qoff = li ? parseFloat(getComputedStyle(li).getPropertyValue('--qoff')) || 1.2 : 0
      const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      left = Math.min(left, r.left - qoff * remPx)
    }
    if (!Number.isFinite(top)) continue
    // 화면 화소 단위로 맞춘다 — 목록 줄이 섞이면 위치가 소수점(1.4rem=22.4px 등)이라 선이 두 화소에 번져 일반 줄 선보다
    // 얇고 흐려 보였다(2026-11-24). 굵기도 화소 정수배로 고정
    const dpr = window.devicePixelRatio || 1
    const snap = (v: number) => Math.round(v * dpr) / dpr
    const w = Math.max(1, Math.round(3 * dpr)) / dpr
    const x = snap(left) - ox, y = snap(top) - oy, h = snap(bottom) - snap(top) // 화면 기준 위치를 화소에 맞춘 뒤 편집기 기준으로
    bars.push(`<span style="position:absolute;left:${x}px;top:${y}px;height:${h}px;width:${w}px;border-radius:1.5px;background:rgba(var(--ink-rgb),0.28)"></span>`)
  }
  const html = bars.join('')
  if (layer.innerHTML !== html) layer.innerHTML = html
}
// 편집기마다 따로 만든다(한 화면에 편집기가 여러 개면 층을 나눠 써야 해서)
function makeQuoteBarPlugin(): Plugin {
  const layer = typeof document !== 'undefined' ? document.createElement('div') : null
  if (layer) {
    layer.className = 'quote-bar-layer'
    layer.contentEditable = 'false'
    layer.setAttribute('aria-hidden', 'true')
  }
  return new Plugin({
    key: quoteBarKey,
    props: {
      // 층을 담을 위젯 — 같은 key라 매번 같은 DOM을 재사용한다
      decorations(state): DecorationSet | null {
        if (!layer) return null
        return DecorationSet.create(state.doc, [Decoration.widget(0, layer, { key: 'quote-bar-layer', side: -1, ignoreSelection: true })])
      },
      attributes: { class: 'has-quote-bars' },
    },
    view(view) {
      if (!layer) return {}
      let raf = 0
      const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => drawQuoteBars(view, layer)) }
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(redraw) : null
      ro?.observe(view.dom)
      redraw()
      return {
        update: () => redraw(),
        destroy: () => { cancelAnimationFrame(raf); ro?.disconnect() },
      }
    },
  })
}

export const QuoteLineAttribute = Extension.create({
  name: 'quoteLineAttribute',
  addProseMirrorPlugins() { return [makeQuoteBarPlugin()] },
  addGlobalAttributes() {
    return [{
      types: VOICE_TYPES,
      attributes: {
        quoteLine: {
          default: false,
          keepOnSplit: false,
          parseHTML: el => el.getAttribute('data-quote') === '1',
          renderHTML: attrs => (attrs.quoteLine ? { 'data-quote': '1' } : {}),
        },
      },
    }]
  },
})

/** Alt+3 — 고른 줄(커서만 있으면 그 줄)이 모두 세로선이면 끄고, 아니면 모두 켠다. 대상 줄이 없으면 false */
export function toggleQuoteLines(editor: Editor): boolean {
  if (editor.view.composing) return false
  const blocks = voiceBlocksInSelection(editor)
  if (blocks.length === 0) return false
  const on = !blocks.every(b => b.node.attrs.quoteLine)
  const tr = editor.state.tr
  for (const b of blocks) tr.setNodeMarkup(b.pos, undefined, { ...b.node.attrs, quoteLine: on })
  editor.view.dispatch(tr)
  return true
}

// 끌어서 고른 범위가 다음 줄 맨 앞(또는 이전 줄 맨 끝)에만 살짝 걸친 경우 그 줄은 뺀다(2026-11-24 제보:
// 화면엔 2·3행만 칠해져 보여도 끝이 4행 맨 앞에 걸려 3줄이 잡히던 것). 줄 표시·Tab 범위 계산 공통
export function trimmedSelectionRange(state: EditorState): { from: number; to: number } {
  const { from, to, empty, $from, $to } = state.selection
  if (empty) return { from, to }
  let f = from, t = to
  if ($to.parent.isTextblock && $to.parentOffset === 0 && $to.depth > 0) {
    const prev = Selection.findFrom(state.doc.resolve($to.before()), -1, true)
    if (prev && prev.$head.pos >= f) t = prev.$head.pos
  }
  if ($from.parent.isTextblock && $from.parentOffset === $from.parent.content.size && $from.depth > 0) {
    const next = Selection.findFrom(state.doc.resolve($from.after()), 1, true)
    if (next && next.$head.pos <= t) f = next.$head.pos
  }
  return f <= t ? { from: f, to: t } : { from, to }
}

function voiceBlocksInSelection(editor: Editor): { pos: number; node: PMNode }[] {
  const { state } = editor
  const { $from, empty } = state.selection
  const { from, to } = trimmedSelectionRange(state)
  const blocks: { pos: number; node: PMNode }[] = []
  if (empty) {
    if (VOICE_TYPES.includes($from.parent.type.name)) blocks.push({ pos: $from.before(), node: $from.parent })
  } else {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (VOICE_TYPES.includes(node.type.name)) blocks.push({ pos, node })
    })
  }
  return blocks
}

// 커서가 있는 줄의 표시 (툴바 상태 표시용)
export function getVoiceAtSelection(editor: Editor): VoiceTarget | null {
  const { $from } = editor.state.selection
  if (!VOICE_TYPES.includes($from.parent.type.name)) return null
  const v = $from.parent.attrs.voice
  return isVoiceTarget(v) ? v : null
}

export function todayYmd(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// 선택 범위(커서만 있으면 그 줄)의 줄들을 target으로 표시, null이면 해제. 속성만 바꾸고 문서 구조는
// 건드리지 않는다. 이미 표시된 줄의 대상만 바꿀 때는 발언 ID·표시일을 유지한다(표시일이 없던 예전 표시에
// 날짜를 새로 채우지 않음). 새로 표시하는 줄은 새 ID + 오늘 표시일. 대상 줄을 특정할 수 없으면 false.
export function setVoiceAtSelection(editor: Editor, target: VoiceTarget | null): boolean {
  if (editor.view.composing) return false
  const blocks = voiceBlocksInSelection(editor)
  if (blocks.length === 0) return false
  const tr = editor.state.tr
  for (const b of blocks) {
    const tagged = isVoiceTarget(b.node.attrs.voice)
    tr.setNodeMarkup(b.pos, undefined, target
      ? { ...b.node.attrs, voice: target,
          voiceId: tagged && b.node.attrs.voiceId ? b.node.attrs.voiceId : newVoiceId(),
          voiceAt: tagged ? b.node.attrs.voiceAt : todayYmd() }
      : { ...b.node.attrs, voice: null, voiceId: null, voiceAt: null })
  }
  editor.view.dispatch(tr)
  return true
}

// 단축키 동작 — 선택한 줄이 모두 이미 target이면 전부 해제, 아니면 전부 target으로 통일
export function toggleVoiceAtSelection(editor: Editor, target: VoiceTarget): boolean {
  const blocks = voiceBlocksInSelection(editor)
  if (blocks.length === 0) return false
  return setVoiceAtSelection(editor, blocks.every(b => b.node.attrs.voice === target) ? null : target)
}

// ── Enter로 줄을 나누면 빨간펜·형광펜 끊기 ─────────────────────────────────────
// Tiptap 기본 Enter(splitBlock/splitListItem)는 keepMarks라 Alt+1(글자색)/Alt+2(형광펜)가 다음 줄로
// 따라 넘어갔다. Enter가 만든 트랜잭션 직후 저장 서식(storedMarks)에서 두 서식만 빼, 새 줄에서
// 치는 글자는 서식 없이 시작하게 한다. 굵게·글자크기 등 다른 서식은 그대로 둔다.
function stripPenMarks(marks: readonly PMMark[]): PMMark[] | null {
  let changed = false
  const next: PMMark[] = []
  for (const m of marks) {
    if (m.type.name === 'highlight') { changed = true; continue }
    if (m.type.name === 'textStyle' && m.attrs.color) {
      changed = true
      const rest = { ...m.attrs, color: null }
      if (Object.values(rest).some(v => v != null)) next.push(m.type.create(rest))
      continue
    }
    next.push(m)
  }
  return changed ? next : null
}

// ── Alt+1/Alt+2 전에 화면 선택을 편집기 선택으로 맞추기 ─────────────────────────
// 사용자 신고(2026-11-18, 빠른 메모): 11행 일부를 블록 잡고 Alt+1 → 11행은 안 바뀌고 위쪽 행의
// 빨간펜/형광펜이 풀림, Ctrl+Z 한 번에 복원. 서식 명령은 편집기(ProseMirror)가 기억하는 선택에만
// 적용되므로, 편집기 선택이 화면 선택보다 뒤처져(예: 앞서 서식을 준 위쪽 범위) 남아 있었던 것.
// 그 상태의 Alt+1은 "이미 빨강 → 끄기"로 판단해 위쪽 서식을 지운다. 명령 직전에 화면(DOM) 선택을
// 읽어 다르면 편집기 선택을 그것으로 맞춘다. 표 칸 선택·이미지 선택 등은 건드리지 않는다.
export function syncSelectionFromDom(editor: Editor) {
  const view = editor.view
  const cur = view.state.selection
  if (!(cur instanceof TextSelection) && !(cur instanceof AllSelection)) return
  const sel = view.dom.ownerDocument.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !sel.focusNode) return
  if (!view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return
  try {
    const anchor = view.posAtDOM(sel.anchorNode, sel.anchorOffset)
    const head = view.posAtDOM(sel.focusNode, sel.focusOffset)
    if (cur.anchor === anchor && cur.head === head) return
    // Ctrl+A(전체 선택)는 화면상 위치가 문서 끝 경계와 1~2칸 다를 수 있어 그대로 둔다
    if (cur instanceof AllSelection && Math.min(anchor, head) <= 2 && Math.max(anchor, head) >= view.state.doc.content.size - 2) return
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)))
  } catch { /* DOM 위치를 못 읽으면 기존 선택 유지 */ }
}

// ── Alt+1 / Alt+2 누를 때마다 색 바꾸기 (2026-11-19) ─────────────────────────────
// Alt+1 글자색: 빨강 → 파랑 → 흐림(덜 중요) → 해제. Alt+2 형광펜: 노랑 → 초록 → 분홍 → 해제.
// 형광펜에 파랑을 안 넣는 이유: 토글 제목 음영이 파랑 계열이라 구분이 안 된다.
// 목록에 없는 색(툴바로 고른 주황 등)이면 첫 색부터 시작한다.
export const PEN_COLORS = ['#EF4444', '#3B82F6', '#9CA3AF'] as const
export const HILITE_COLORS = ['#FEF08A', '#BBF7D0', '#FBCFE8'] as const

function nextInCycle(cycle: readonly string[], current: unknown): string | null {
  const i = typeof current === 'string' ? cycle.findIndex(c => c.toLowerCase() === current.toLowerCase()) : -1
  return i === -1 ? cycle[0] : (cycle[i + 1] ?? null)
}

export function cyclePenColor(editor: Editor) {
  syncSelectionFromDom(editor)
  const next = nextInCycle(PEN_COLORS, editor.getAttributes('textStyle').color)
  if (next) editor.chain().focus().setColor(next).run()
  else editor.chain().focus().unsetColor().run()
}

export function cycleHighlight(editor: Editor) {
  syncSelectionFromDom(editor)
  const next = nextInCycle(HILITE_COLORS, editor.isActive('highlight') ? editor.getAttributes('highlight').color : null)
  if (next) editor.chain().focus().setHighlight({ color: next }).run()
  else editor.chain().focus().unsetHighlight().run()
}

// Ctrl+Y 취소선 (Ctrl+U 밑줄·Ctrl+I 기울임은 Tiptap 기본). 기본 Ctrl+Y(다시 실행)보다 먼저 잡는다 —
// 다시 실행은 Ctrl+Shift+Z로 계속 된다.
export const StrikeShortcut = Extension.create({
  name: 'strikeShortcut',
  priority: 1000,
  addKeyboardShortcuts() {
    return { 'Mod-y': () => this.editor.commands.toggleStrike() }
  },
})

export const EnterClearsPen = Extension.create<unknown, { armed: boolean }>({
  name: 'enterClearsPen',
  priority: 1000,  // StarterKit·ListItem의 Enter보다 먼저 — 표시만 하고 false로 원래 Enter에 넘긴다
  addStorage() { return { armed: false } },
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        this.storage.armed = true
        // Enter가 아무 변경도 못 만든 경우 다음 입력에 엉뚱하게 적용되지 않도록 바로 해제
        setTimeout(() => { this.storage.armed = false }, 0)
        return false
      },
    }
  },
  addProseMirrorPlugins() {
    const storage = this.storage
    return [new Plugin({
      key: new PluginKey('enterClearsPen'),
      appendTransaction(trs, _old, state) {
        if (!storage.armed || !trs.some(tr => tr.docChanged)) return null
        storage.armed = false
        if (!state.selection.empty) return null
        const next = stripPenMarks(state.storedMarks ?? state.selection.$from.marks())
        return next ? state.tr.setStoredMarks(next) : null
      },
    })]
  },
})

// ── 가로줄(--- 입력): 끌어서 옮기기 + × 바로 삭제 (2026-11-18, 수시보고 슬라이드 나눔) ──
// 저장 HTML은 그대로 <hr>(renderHTML 미변경) — 편집 화면에서만 [⠿ 손잡이][줄][×] 묶음으로 그린다.
// 노드를 draggable로 두면 ProseMirror가 줄 묶음을 끌 때 노드째 옮겨 준다(놓은 자리로 이동).
// ×는 누르는 순간 그 줄만 지운다(편집기 클릭으로 처리되지 않게 stopEvent로 막음).
export const MovableHorizontalRule = HorizontalRule.extend({
  draggable: true,
  addNodeView() {
    return ({ editor, getPos }) => {
      const dom = document.createElement('div')
      dom.className = 'hr-block'
      const handle = document.createElement('span')
      handle.className = 'hr-handle'
      handle.textContent = '⠿'
      handle.title = '끌어서 옮기기'
      const line = document.createElement('hr')
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'hr-delete'
      del.textContent = '×'
      del.title = '이 줄 지우기'
      del.addEventListener('mousedown', e => e.preventDefault())
      del.addEventListener('click', e => {
        e.preventDefault()
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (typeof pos !== 'number' || !editor.isEditable) return
        editor.chain().focus().deleteRange({ from: pos, to: pos + 1 }).run()
      })
      dom.append(handle, line, del)
      return {
        dom,
        stopEvent: (e: Event) => e.target === del,
        ignoreMutation: () => true,
      }
    }
  },
})

// 모듈 레벨 상수 — 렌더마다 새 참조 생성 방지 (Tiptap v3에서 extensions 참조 변경 시 refreshEditorInstance 호출됨)
// Quick Memo/생각스케치가 공유하는 최소 코어. Quick Memo 전용 기능(Image 붙여넣기 등)은
// 각 에디터가 이 배열 위에 자신만 추가한다.
// 기울임은 Ctrl+I·툴바로만 — "text * text * text"처럼 별표를 그냥 쓰면 *…* 입력/붙여넣기
// 규칙이 별표를 지우고 기울임으로 바꿔버려서 그 자동 변환만 끈다(기존 기울임 HTML은 그대로 읽힘).
const ItalicNoMarkdown = Italic.extend({
  addInputRules() { return [] },
  addPasteRules() { return [] },
})

// ── 고른 글 안을 다시 끌면 새로 고르기 (2026-12-03 제보) ─────────────────────────────
// 세 줄을 잡아 Alt+1로 파랑을 준 뒤 3번째 줄만 다시 끌어 잡으면, 브라우저는 "이미 고른 글 끌어 옮기기"로
// 처리해 선택이 세 줄 그대로 남았다 → 이어서 누른 Alt+1이 세 줄 전부에 적용돼 위 두 줄 파랑까지 풀렸다.
// 고른 범위 안을 왼쪽 버튼으로 한 번 누르면(Shift·더블/세 번 클릭·그림·가로줄 손잡이 제외) 먼저 그 자리로
// 커서를 옮겨, 브라우저가 끌어 옮기기 대신 그 자리부터 새로 고르게 한다. (고른 글을 끌어 옮기는 기능은 빠짐)
export const ReselectInsideSelection = Extension.create({
  name: 'reselectInsideSelection',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('reselectInsideSelection'),
      props: {
        handleDOMEvents: {
          mousedown(view, e) {
            if (e.button !== 0 || e.detail > 1 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false
            const sel = view.state.selection
            if (!(sel instanceof TextSelection) || sel.empty) return false
            const target = e.target as HTMLElement | null
            if (target?.closest?.('[contenteditable="false"], img, .hr-block')) return false
            const hit = view.posAtCoords({ left: e.clientX, top: e.clientY })
            if (!hit || hit.pos <= sel.from || hit.pos >= sel.to) return false
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, hit.pos)))
            return false // 기본 동작(그 자리부터 끌어 고르기)은 그대로
          },
        },
      },
    })]
  },
})

// ── "> " 토글 — 모든 편집기 공통(예전엔 enableToggle 화면만이라 나머지 화면에선 인용구가 생겼다) ──
const GtToggleRule = Extension.create({
  name: 'gtToggleRule',
  priority: 1000,
  addInputRules() {
    const { schema } = this.editor
    if (!schema.nodes.details) return []
    return [
      new InputRule({
        find: /^>\s$/,
        handler: ({ state, range }) => {
          const { tr } = state
          const $from = tr.doc.resolve(range.from)
          // 제목(H1~H3) 줄도 토글로 — 제목 글자가 토글 제목이 된다
          if ($from.parent.type !== schema.nodes.paragraph && $from.parent.type !== schema.nodes.heading) return null
          const container = $from.node(-1)
          const index = $from.index(-1)
          if (!container.canReplaceWith(index, index + 1, schema.nodes.details)) return null

          tr.delete(range.from, range.to)
          const start = $from.before()
          const para = tr.doc.nodeAt(start)
          if (!para) return null
          // summary는 text*만 허용 — 줄의 기존 텍스트(마크 포함)만 제목으로 옮긴다
          const texts: PMNode[] = []
          para.forEach(child => { if (child.isText) texts.push(child) })
          const details = schema.nodes.details.create({ open: true }, [
            schema.nodes.detailsSummary.create(null, texts),
            schema.nodes.detailsContent.create(null, schema.nodes.paragraph.create()),
          ])
          tr.replaceWith(start, start + para.nodeSize, details)
          tr.setSelection(TextSelection.create(tr.doc, start + 2))
        },
      }),
    ]
  },
})

// "> "는 토글 전용(2026-12-03 제보: 토글 대신 Alt+3과 같은 세로선이 생김) — 토글을 만들 수 없는 줄(제목 줄 등)에서
// StarterKit 인용구의 "> " 규칙이 대신 걸려 인용구가 됐다. 인용구는 '" '(토글 입력 화면)·예전 문서로만 만든다.
const QuoteNoGtRule = Blockquote.extend({ addInputRules() { return [] } })

export const BASE_TIPTAP_EXTENSIONS = [
  StarterKit.configure({ orderedList: false, italic: false, horizontalRule: false, blockquote: false }),
  QuoteNoGtRule,  // StarterKit v3에 Underline 포함
  MovableHorizontalRule,
  ItalicNoMarkdown,
  CustomOrderedList,
  TextStyle,
  Color,
  Highlight.configure({ multicolor: true }),
  ArrowShortcuts,
  // 토글 스키마는 모든 에디터에 등록한다 — 토글 입력을 켠 화면(ToggleInputRules)에서 만든
  // <details>를 다른 화면의 에디터가 열어도 스키마에 없어서 벗겨진 채 autosave되지 않도록.
  // persist: 열림/닫힘 상태를 문서에 저장(노션처럼 다시 열어도 유지, 읽기 화면은 <details open>)
  SyncedDetails.configure({ persist: true, HTMLAttributes: { class: 'details' } }),
  DetailsSummary,
  DetailsContent,
  QaAttribute,
  VoiceAttribute,
  QuoteLineAttribute,
  EnterClearsPen,
  StrikeShortcut,
  ReselectInsideSelection,
  GtToggleRule,
]

// ── Ctrl+Enter 토글 열기/닫기 ─────────────────────────────────────────────────
// 커서가 토글 제목/내용 안에 있으면(가장 가까운 토글 기준) 열림 상태를 뒤집는다.
// 닫으면 토글 바로 아래 줄 맨 앞으로(아래가 문단이 아니면 빈 문단을 만들어서), 열면 토글 내용의
// 마지막 줄 끝으로 커서를 옮긴다. 토글 밖이면 false — 호출부가 원래 Ctrl+Enter(저장 등)를 수행.
export function toggleDetailsAtSelection(editor: Editor): boolean {
  const { state } = editor
  const { schema } = state
  const detailsType = schema.nodes.details
  if (!detailsType) return false
  const { $from } = state.selection
  let depth = $from.depth
  while (depth > 0 && $from.node(depth).type !== detailsType) depth--
  if (depth === 0) return false

  const details = $from.node(depth)
  const pos = $from.before(depth)
  const open = !details.attrs.open
  const tr = state.tr.setNodeMarkup(pos, undefined, { ...details.attrs, open })

  if (open) {
    // Details의 detailsSelection 플러그인이 "DOM상 숨겨진 내용 안의 커서"를 밖으로 밀어내므로
    // 같은 트랜잭션에서 커서를 넣으면 튕긴다 — 먼저 열어서 nodeView가 내용을 보이게 한 뒤
    // (dispatch는 DOM 갱신까지 동기) 두 번째 트랜잭션으로 커서를 옮긴다.
    editor.view.dispatch(tr)
    // details = summary + detailsContent → detailsContent 끝(닫는 태그 직전)에서 뒤로 가장 가까운 커서 위치
    const contentEnd = pos + details.nodeSize - 2
    const sel = Selection.findFrom(editor.state.doc.resolve(contentEnd), -1, true)
    if (sel) editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView())
    return true
  } else {
    const after = pos + details.nodeSize
    const next = tr.doc.resolve(after).nodeAfter
    if (!next || next.type !== schema.nodes.paragraph) {
      tr.insert(after, schema.nodes.paragraph.create())
    }
    tr.setSelection(TextSelection.create(tr.doc, after + 1))
  }
  editor.view.dispatch(tr.scrollIntoView())
  return true
}

// ── 토글 층위·순서 이동 (Tab / Shift+Tab / Alt+Shift+↑↓) ─────────────────────────
// 이동 단위: 커서가 토글 제목이면 그 토글 통째로, 아니면 커서를 품은 블록 중 토글 내용(또는 문서)의
// 바로 아래 자식(문단·목록·토글 등). 목록 안 Tab/Shift+Tab은 호출부가 목록 들여쓰기로 먼저 처리한다.
//  in  : 바로 위 형제 토글의 내용 끝으로 넣기(닫혀 있으면 열고, 내용이 빈 줄 하나뿐이면 그 줄을 대체)
//  out : 감싼 토글 바로 아래로 꺼내기 — 뒤에 있던 형제들은 원래 토글 안에 그대로 남긴다
//  up/down : 같은 층의 앞/뒤 형제와 자리 바꾸기, 층의 처음/끝이면 감싼 토글 바깥 앞/뒤로 빠져나간다
export type ToggleMove = 'in' | 'out' | 'up' | 'down'

export function moveBlockInToggle(editor: Editor, dir: ToggleMove): boolean {
  const { state } = editor
  const { schema } = state
  const detailsType = schema.nodes.details
  const contentType = schema.nodes.detailsContent
  if (!detailsType || !contentType) return false
  const { $from, from, to } = state.selection

  let depth = -1
  if ($from.parent.type === schema.nodes.detailsSummary) depth = $from.depth - 1
  else {
    for (let d = $from.depth; d > 0; d--) {
      const parentType = $from.node(d - 1).type
      if (parentType === contentType || d === 1) { depth = d; break }
    }
  }
  if (depth < 1) return false

  const node = $from.node(depth)
  const pos = $from.before(depth)
  const container = $from.node(depth - 1)
  const index = $from.index(depth - 1)
  const inToggle = container.type === contentType
  // 감싼 토글(details) — container가 detailsContent일 때만
  const outerPos = inToggle ? $from.before(depth - 2) : -1
  const outer = inToggle ? $from.node(depth - 2) : null

  let insertPos: number
  let target: { pos: number; node: PMNode } | null = null
  if (dir === 'in') {
    if (index === 0) return false
    const prev = container.child(index - 1)
    if (prev.type !== detailsType) return false
    const prevPos = pos - prev.nodeSize
    target = { pos: prevPos, node: prev }
    insertPos = prevPos + prev.nodeSize - 2  // 내용(detailsContent) 끝
  } else if (dir === 'out') {
    if (!outer) return false
    insertPos = outerPos + outer.nodeSize
  } else if (dir === 'up') {
    if (index > 0) insertPos = pos - container.child(index - 1).nodeSize
    else if (outer) insertPos = outerPos
    else return false
  } else {
    if (index < container.childCount - 1) insertPos = pos + node.nodeSize + container.child(index + 1).nodeSize
    else if (outer) insertPos = outerPos + outer.nodeSize
    else return false
  }

  // 닫힌 토글 안으로 넣을 때: 먼저 열어 내용을 보이게 한 뒤 옮긴다 — 같은 트랜잭션에서 커서를
  // 숨겨진 내용 안에 두면 detailsSelection 플러그인이 밖으로 밀어낸다(toggleDetailsAtSelection 참고).
  if (target && !target.node.attrs.open) {
    editor.view.dispatch(state.tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, open: true }))
  }

  const tr = editor.state.tr
  tr.insert(insertPos, node)
  const delFrom = tr.mapping.map(pos, 1)
  tr.delete(delFrom, delFrom + node.nodeSize)
  let start = tr.mapping.slice(1).map(insertPos, -1)

  // 빠져나온 자리의 토글 내용이 비면 빈 줄 하나를 채운다(detailsContent는 block+)
  if (inToggle) {
    const $old = tr.doc.resolve(delFrom)
    if ($old.parent.type === contentType && $old.parent.childCount === 0) {
      const mark = tr.steps.length
      tr.insert(delFrom, schema.nodes.paragraph.create())
      start = tr.mapping.slice(mark).map(start)
    }
  }
  // 넣은 토글의 내용이 빈 줄 하나뿐이었으면 그 빈 줄을 대체한다
  if (target) {
    const content = target.node.lastChild
    const only = content && content.childCount === 1 ? content.firstChild : null
    if (only && only.type === schema.nodes.paragraph && only.content.size === 0) {
      const $start = tr.doc.resolve(start)
      const placeholderPos = $start.posAtIndex($start.index() - 1)
      const mark = tr.steps.length
      tr.delete(placeholderPos, placeholderPos + only.nodeSize)
      start = tr.mapping.slice(mark).map(start)
    }
  }

  const maxPos = start + node.nodeSize
  const clamp = (p: number) => Math.min(Math.max(p, start + 1), maxPos - 1)
  try {
    tr.setSelection(TextSelection.create(tr.doc, clamp(start + (from - pos)), clamp(start + (to - pos))))
  } catch { /* 선택 복원 실패 시 기본 매핑 유지 */ }
  editor.view.dispatch(tr.scrollIntoView())
  return true
}

// ── 노션식 토글 입력 규칙 (Quick Memo/생각스케치/회의록/프로젝트에만 추가) ─────────
// "> " → 토글(현재 줄이 토글 제목), '" ' → 인용구. StarterKit Blockquote의 "> " 규칙보다
// 먼저 매칭되도록 priority를 올린다(input rule은 priority 높은 확장부터 첫 매칭만 적용).
export const ToggleInputRules = Extension.create({
  name: 'toggleInputRules',
  priority: 1000,
  // TiptapEditor는 editorProps.handleKeyDown에서 먼저 처리하지만(저장 단축키보다 우선), 생각스케치처럼
  // 자체 Ctrl+Enter 처리가 없는 에디터용으로 여기서도 잡는다(기본값은 HardBreak 삽입).
  addKeyboardShortcuts() {
    return {
      'Mod-Enter': () => toggleDetailsAtSelection(this.editor),
      // Tab/Shift+Tab은 각 에디터의 handleKeyDown에서 목록 처리 뒤에 moveBlockInToggle을 부른다
      'Alt-Shift-ArrowUp': () => moveBlockInToggle(this.editor, 'up'),
      'Alt-Shift-ArrowDown': () => moveBlockInToggle(this.editor, 'down'),
    }
  },
  addInputRules() {
    const { schema } = this.editor
    return [
      wrappingInputRule({ find: /^\s*"\s$/, type: schema.nodes.blockquote }),
    ]
  },
})

// ── 중첩 리스트 backspace/delete 보정 (Quick Memo/생각스케치 공용) ─────────────

// Backspace on an already-empty, childless list item: ProseMirror's default
// liftListItem chain (StarterKit's ListKeymap) outdents the item one level per
// press instead of removing it, and — when the item isn't the last child of
// its list — that lift SPLITS the surrounding orderedList into separate
// sibling ol nodes (nesting the trailing siblings underneath the lifted item).
// Each split-off ol keeps the default start=1, so a later item that used to
// read "3." renders as "1." once it lands in its own detached ol. Nested lists
// several levels deep can cascade through this on repeated backspaces until it
// reaches the top-level list. Intercepting only this exact case (empty leaf
// item, cursor at its start) and splicing the listItem straight out of its
// parent list's content sidesteps the lift chain entirely, so numbering for
// every remaining sibling stays correct automatically (same ol, same CSS
// counter). All other backspace/delete behavior is untouched.
export function removeEmptyListItemOnBackspace(editor: Editor): boolean {
  const { state } = editor
  const { selection } = state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parentOffset !== 0) return false
  if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) return false
  if ($from.depth < 3) return false

  const liDepth = $from.depth - 1
  const li = $from.node(liDepth)
  if (li.type.name !== 'listItem' || li.childCount !== 1) return false
  const list = $from.node(liDepth - 1)
  if (!list || (list.type.name !== 'orderedList' && list.type.name !== 'bulletList')) return false

  const liStart = $from.before(liDepth)
  const liEnd = $from.after(liDepth)

  return editor.chain().focus().command(({ tr, dispatch }) => {
    if (!dispatch) return true
    if (list.childCount === 1) {
      // Sole item in this list — the whole list node goes away, not just the item.
      const listStart = $from.before(liDepth - 1)
      const listEnd = $from.after(liDepth - 1)
      const listParent = $from.node(liDepth - 2)
      if (listParent && listParent.type.name === 'listItem') {
        // This list is nested inside another listItem, whose content model
        // ("paragraph block*") guarantees a paragraph already precedes it —
        // deleting the list outright leaves that parent listItem with valid,
        // untouched content. Replacing it with an empty paragraph instead (as
        // below) would leave that placeholder behind as a second paragraph
        // sibling inside the parent listItem — a residue that the guard above
        // (`li.childCount !== 1`) can no longer recognize as "the empty list
        // item" on the next Backspace, so it falls through to Tiptap's default
        // ListKeymap handling, which lifts the whole parent item out of its
        // list one level per keystroke — splitting the surrounding ordered
        // list in two once it reaches the top level. Deleting the list
        // in-place avoids ever creating that residue.
        tr.delete(listStart, listEnd)
        tr.setSelection(TextSelection.near(tr.doc.resolve(listStart), -1))
      } else {
        // Top-level (or otherwise non-listItem-nested) list — its container
        // doesn't already have other content guaranteeing validity, so
        // collapse to an empty paragraph instead of deleting outright.
        tr.replaceWith(listStart, listEnd, state.schema.nodes.paragraph.create())
        tr.setSelection(TextSelection.near(tr.doc.resolve(listStart + 1)))
      }
    } else if ($from.index(liDepth - 1) === 0 && $from.node(liDepth - 2)?.type.name !== 'listItem') {
      // 최상위 리스트의 "첫 번째" 빈 항목 — 지우기만 하면 앞에 갈 곳이 없어 커서가 다음
      // 항목(원래 1번 텍스트)에 붙어, 사용자 눈에는 "텍스트가 다시 1번으로 올라오고 번호도
      // 유지"되는 것처럼 보였다(2026-10-02 회의록 상세 제보: 1번 위에 빈 줄을 못 만듦).
      // 노션처럼 이 항목을 리스트 바로 위의 빈 문단으로 바꿔, 리스트 위에 공백행을 만들 수 있게 한다.
      const listStart = $from.before(liDepth - 1)
      tr.delete(liStart, liEnd)
      tr.insert(listStart, state.schema.nodes.paragraph.create())
      tr.setSelection(TextSelection.create(tr.doc, listStart + 1))
    } else {
      tr.delete(liStart, liEnd)
      tr.setSelection(TextSelection.near(tr.doc.resolve(liStart), -1))
    }
    dispatch(tr)
    return true
  }).run()
}

// Backspace on an empty paragraph that is a listItem's FIRST child, where that
// listItem's ONLY other content is a nested list (childCount === 2): the
// listItem itself isn't empty/removable the way removeEmptyListItemOnBackspace
// handles (it has real content — the nested list), so that function's
// `childCount !== 1` guard correctly leaves this case alone. Left untouched,
// it falls to Tiptap's default ListKeymap, whose handleBackspace only checks
// "cursor at offset 0 inside some listItem" and calls liftListItem — which,
// for a listItem carrying a nested list, lifts the WHOLE item (empty
// paragraph + nested list) out via prosemirror-schema-list. When this listItem
// sits directly in the outermost list, that lift routes to liftOutOfList
// (confirmed via prosemirror-schema-list source: liftToOuterList only runs
// when the list's own parent is itself a listItem, which isn't the case here),
// and liftOutOfList unwraps the nested list to bare top-level flow content and
// splits the surrounding ordered list in two around the removed item — same
// class of split/renumber corruption as the leaf-item bug above, but via a
// different trigger (a non-leaf item with a real nested child, not a residue).
//
// Confirmed by inspection that neither prosemirror-schema-list helper fits:
// liftOutOfList has no rejoin step (that's the bug itself), and liftToOuterList
// can't even be reached here (and would be unsafe to force, since its
// ReplaceAroundStep assumes an outer listItem to wrap trailing siblings into).
// So this case is handled the same way as every other handler in this file —
// a direct, precisely-targeted transaction, no lift command involved: replace
// the whole listItem with its nested list's own listItem children, splicing
// them into the parent list at the same slot. The nested list's internal
// structure (its own further nesting, if any) is copied over unchanged since
// we move its `content` Fragment as-is — only the nested list's own wrapper
// node is discarded, nothing inside it is touched.
export function spliceNestedListOnBackspace(editor: Editor): boolean {
  const { state } = editor
  const { selection } = state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parentOffset !== 0) return false
  if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) return false
  if ($from.depth < 3) return false

  const liDepth = $from.depth - 1
  const li = $from.node(liDepth)
  if (li.type.name !== 'listItem') return false
  if ($from.index(liDepth) !== 0) return false
  if (li.childCount !== 2) return false
  const nestedList = li.child(1)
  if (nestedList.type.name !== 'orderedList' && nestedList.type.name !== 'bulletList') return false
  const list = $from.node(liDepth - 1)
  if (!list || (list.type.name !== 'orderedList' && list.type.name !== 'bulletList')) return false

  const liStart = $from.before(liDepth)
  const liEnd = $from.after(liDepth)

  return editor.chain().focus().command(({ tr, dispatch }) => {
    if (!dispatch) return true
    tr.replaceWith(liStart, liEnd, nestedList.content)
    tr.setSelection(TextSelection.near(tr.doc.resolve(liStart + 1), 1))
    dispatch(tr)
    return true
  }).run()
}

// Delete (forward) at the very end of the last item of a nested list: the
// next textblock in document order lives in a shallower list (or a different
// branch entirely), so the default join-forward has to cross a depth
// boundary to reach it. Verified via before/after document JSON: the default
// relocates that next node bodily into the deeper list as an EXTRA sibling
// item without removing the current one — e.g. deleting forward at the end
// of "아" (last child of a level-3 list) pulled the unrelated level-2 item
// "아아" one level deeper, duplicating structure without deleting anything.
// That's a different failure (forward join mis-nesting a sibling) from the
// Backspace lift/split bug above (same-depth list splitting) — same
// "crossing a nested-list depth boundary" class of default-behavior bug, but
// a separate mechanism, so it needs its own handling.
//
// The desired behavior (confirmed with the reporter) isn't "block it" but
// "do the move correctly": delete the current leaf item, and if some
// ancestor list has a following sibling item (walking up past however many
// list levels have none), move THAT sibling node down to replace the current
// item's position — same slot, same depth, current item's own text/node
// discarded. E.g. deleting at the end of "무궁화" (last leaf of a level-3
// list nested three levels under "산이마") pulls "삼천리" — the next item of
// the level-1 list two levels up — down to become the new last item of that
// same level-3 list; "대한으로" then correctly becomes the level-1 list's
// item 2.
//
// Only intercepts the exact edge case: cursor at the true end of a leaf item
// (no nested sub-list of its own) that is the last child of its list. Every
// other Delete path (mid-text, non-last item, item with children) falls
// through untouched and keeps using Tiptap's default merge, which is already
// correct there.
export function pullAncestorSiblingOnDelete(editor: Editor): boolean {
  const { state } = editor
  const { selection } = state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parent.type.name !== 'paragraph' || $from.parentOffset !== $from.parent.content.size) return false
  if ($from.depth < 3) return false

  const liDepth = $from.depth - 1
  const li = $from.node(liDepth)
  if (li.type.name !== 'listItem' || li.childCount !== 1) return false
  const list = $from.node(liDepth - 1)
  if (!list || (list.type.name !== 'orderedList' && list.type.name !== 'bulletList')) return false
  if ($from.index(liDepth - 1) !== list.childCount - 1) return false // not the last item — default merge is safe

  // Walk up through ancestor (listItem, list) pairs looking for the first
  // level where the listItem owning the current nested list has a following
  // sibling in ITS OWN parent list. That sibling is what document order says
  // comes "next" after this whole branch — the item we pull down.
  let ownerLiDepth = liDepth - 2
  let targetParentListDepth = -1
  let targetIndex = -1
  while (ownerLiDepth >= 1) {
    const ownerLi = $from.node(ownerLiDepth)
    const ownerList = $from.node(ownerLiDepth - 1)
    if (!ownerLi || ownerLi.type.name !== 'listItem') break
    if (!ownerList || (ownerList.type.name !== 'orderedList' && ownerList.type.name !== 'bulletList')) break
    const idx = $from.index(ownerLiDepth - 1)
    if (idx < ownerList.childCount - 1) {
      targetParentListDepth = ownerLiDepth - 1
      targetIndex = idx + 1
      break
    }
    ownerLiDepth -= 2
  }
  // Nothing follows anywhere up the list-nesting chain — whatever comes next
  // in the document (if anything) lives outside every enclosing list entirely
  // (e.g. a plain paragraph right after the whole list). That boundary turned
  // out to have the exact same default-behavior bug as the list-to-list
  // crossing above (see mergeNextParagraphOnDelete below, which handles it) —
  // falling through here just hands off to that other function instead of
  // Tiptap's default.
  if (targetIndex === -1) return false

  const targetParentList = $from.node(targetParentListDepth)
  const targetNode = targetParentList.child(targetIndex)
  const targetListStart = $from.start(targetParentListDepth)
  let targetFrom = targetListStart
  for (let i = 0; i < targetIndex; i++) targetFrom += targetParentList.child(i).nodeSize
  const targetTo = targetFrom + targetNode.nodeSize

  const curFrom = $from.before(liDepth)
  const curTo = $from.after(liDepth)
  // Current item is always nested inside the branch that precedes the target
  // sibling in the document, so curTo <= targetFrom always holds — deleting
  // the target first can't shift curFrom/curTo.

  return editor.chain().focus().command(({ tr, dispatch }) => {
    if (!dispatch) return true
    tr.delete(targetFrom, targetTo)
    tr.delete(curFrom, curTo)
    tr.insert(curFrom, targetNode)
    tr.setSelection(TextSelection.near(tr.doc.resolve(curFrom + 1)))
    dispatch(tr)
    return true
  }).run()
}

// Delete (forward) at the very end of a list's last leaf item, when that item
// is the last child at EVERY enclosing nesting level (so
// pullAncestorSiblingOnDelete above finds no ancestor-list sibling to pull
// down) and the node immediately following the outermost list — a plain
// paragraph living directly under the document, outside any list — is what
// document order says comes next.
//
// This is actually the single most common repro of the whole file: type a few
// plain lines, then turn only the first one into "1. " — the rest stay as
// ordinary top-level paragraphs below the new single-item list. Verified via
// before/after document JSON that the default Delete here has the same
// failure mode as every other case above (crossing a list depth boundary):
// pressing Delete at the end of "line1" doesn't merge "line2"'s text in, it
// relocates the whole "line2" paragraph INTO the list as a new second item
// ("2. line2"), leaving "line1" untouched. The two-level depth gap (leaf
// paragraph inside listItem inside list vs. the next paragraph sitting
// directly under the document) was the exact case pullAncestorSiblingOnDelete's
// old comment assumed the default already handled correctly — it doesn't, so
// this needs the same kind of direct transaction: delete the next paragraph
// node and splice its inline content onto the end of the current one, instead
// of routing through any lift/join command.
export function mergeNextParagraphOnDelete(editor: Editor): boolean {
  const { state } = editor
  const { selection } = state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parent.type.name !== 'paragraph' || $from.parentOffset !== $from.parent.content.size) return false
  if ($from.depth < 3) return false

  const liDepth = $from.depth - 1
  const li = $from.node(liDepth)
  if (li.type.name !== 'listItem' || li.childCount !== 1) return false
  const list = $from.node(liDepth - 1)
  if (!list || (list.type.name !== 'orderedList' && list.type.name !== 'bulletList')) return false
  if ($from.index(liDepth - 1) !== list.childCount - 1) return false // not last item in its immediate list

  // Must also be the last item at every enclosing list level above this one —
  // if some ancestor list has a following sibling item, that's
  // pullAncestorSiblingOnDelete's case, not this one.
  // 바깥 목록이 문서 바로 아래가 아니라 토글(detailsContent) 등 다른 블록 안에 있을 수도 있다 —
  // listItem/list 쌍이 끊기는 곳에서 멈추고, 그 자리(container)에서 목록 다음 형제를 찾는다.
  // (예전엔 문서 바로 아래 목록만 처리해 토글 안 빈 불릿에서 Delete가 먹지 않았다 — 2026-11-19)
  let depth = liDepth - 2
  while (depth >= 1) {
    const ownerLi = $from.node(depth)
    const ownerList = $from.node(depth - 1)
    if (ownerLi.type.name !== 'listItem') break
    if (ownerList.type.name !== 'orderedList' && ownerList.type.name !== 'bulletList') break
    if ($from.index(depth - 1) !== ownerList.childCount - 1) return false
    depth -= 2
  }

  // depth = 가장 바깥 목록을 품은 블록(문서 또는 토글 본문 등)의 깊이, depth + 1 = 가장 바깥 목록
  const container = $from.node(depth)
  const listIndex = $from.index(depth)
  if (listIndex + 1 >= container.childCount) return false
  const nextNode = container.child(listIndex + 1)
  // 일반 문단뿐 아니라 제목(h1~h3)처럼 글줄 블록이면 그 글을 끌어올린다(코드블록은 제외)
  if (!nextNode.isTextblock || nextNode.type.name === 'codeBlock') return false

  const insertPos = $from.pos
  const nextFrom = $from.after(depth + 1)
  const nextTo = nextFrom + nextNode.nodeSize

  return editor.chain().focus().command(({ tr, dispatch }) => {
    if (!dispatch) return true
    tr.delete(nextFrom, nextTo)
    tr.insert(insertPos, nextNode.content)
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos)))
    dispatch(tr)
    return true
  }).run()
}

/** Backspace/Delete 키다운에서 위 네 보정을 순서대로 시도 — 처리했으면 true. */
// 목록 항목 안의 "두 번째 이후 빈 줄"(불릿 없이 들여쓴 줄)에서 Backspace — 그 줄만 한 단계 왼쪽으로(2026-11-24 제보:
// 편집기 기본 동작은 그 줄이 든 목록 항목 전체를 liftListItem으로 끌어내 위쪽 ○ 항목까지 같이 왼쪽으로 밀렸다).
// - 그 줄이 항목의 마지막 줄 + 항목이 목록의 마지막이면: 목록 바로 뒤로 옮긴다(부모가 목록 항목이면 그 항목 안, 아니면 목록 밖 일반 줄)
// - 그 밖(중간에 끼인 빈 줄)이면: 그 빈 줄만 지우고 커서는 윗줄 끝으로
export function outdentEmptyContinuationOnBackspace(editor: Editor): boolean {
  const { state } = editor
  const { selection } = state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parentOffset !== 0 || $from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) return false
  const liDepth = $from.depth - 1
  if (liDepth < 2) return false
  const li = $from.node(liDepth)
  if (li.type.name !== 'listItem' && li.type.name !== 'taskItem') return false
  const idxInLi = $from.index(liDepth)
  if (idxInLi === 0) return false // 항목의 첫 줄(불릿 줄)은 기존 처리에 맡긴다
  const list = $from.node(liDepth - 1)
  const pStart = $from.before($from.depth), pEnd = $from.after($from.depth)
  const lastInLi = idxInLi === li.childCount - 1
  const lastInList = $from.index(liDepth - 1) === list.childCount - 1
  return editor.chain().focus().command(({ tr, dispatch }) => {
    if (!dispatch) return true
    if (lastInLi && lastInList) {
      const listEnd = $from.after(liDepth - 1)
      tr.insert(listEnd, state.schema.nodes.paragraph.create())
      tr.delete(pStart, pEnd)
      const at = tr.mapping.map(listEnd, -1) - (pEnd - pStart) + 1
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(Math.max(at, 0), tr.doc.content.size)), 1))
    } else {
      tr.delete(pStart, pEnd)
      tr.setSelection(TextSelection.near(tr.doc.resolve(pStart), -1))
    }
    dispatch(tr)
    return true
  }).run()
}

// Tab / Shift+Tab 들여쓰기·내어쓰기(2026-11-24 사용자 요청: "개별 행만, 블록 잡으면 묶인 행 전부").
// - 블록을 잡았으면: 잡힌 항목 전부(기본 sink/liftListItem과 같음)
// - 커서만 있으면: 그 줄만. 그 항목에 딸린 하위 목록(줄 중간 Enter로 나뉘며 뒤 조각에 따라온 하위 항목 등)은 제 단계에 그대로 둔다
//   · 들여쓰기: 항목을 한 단계 넣은 뒤, 딸려 들어간 하위 항목들을 그 항목 바로 뒤 형제로 꺼낸다(원래 단계 유지)
//   · 내어쓰기: 하위 항목들을 바로 위 형제 항목의 하위 목록 끝으로 먼저 옮기고(원래 단계 유지) 그 항목만 꺼낸다
const LIST_TYPES = new Set(['bulletList', 'orderedList'])
function nearestListItemDepth(editor: Editor): number {
  const { $from } = editor.state.selection
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'listItem') return d
  return -1
}
export function indentListLine(editor: Editor, dir: 'in' | 'out'): boolean {
  const sel = editor.state.selection
  const run = () => dir === 'in' ? editor.chain().focus().sinkListItem('listItem').run() : editor.chain().focus().liftListItem('listItem').run()
  if (!sel.empty) {
    // 다음 줄 맨 앞·이전 줄 맨 끝에만 걸친 줄은 빼고(화면에 칠해진 줄만) 들여쓰기
    const { from, to } = trimmedSelectionRange(editor.state)
    if (from !== sel.from || to !== sel.to) editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
    return run()
  }
  const d = nearestListItemDepth(editor)
  if (d < 0) return run()
  const $f = editor.state.selection.$from
  const li = $f.node(d)
  const nested = li.childCount > 1 && LIST_TYPES.has(li.lastChild!.type.name) ? li.lastChild! : null
  if (!nested) return run()
  if (dir === 'in') {
    if (!run()) return false
    const d2 = nearestListItemDepth(editor)
    if (d2 < 0) return true
    const $2 = editor.state.selection.$from
    const li2 = $2.node(d2)
    const inner = li2.lastChild
    if (!inner || !LIST_TYPES.has(inner.type.name) || li2.childCount < 2) return true
    const liEnd = $2.after(d2)
    const innerEnd = liEnd - 1, innerStart = innerEnd - inner.nodeSize
    return editor.chain().command(({ tr, dispatch }) => {
      if (!dispatch) return true
      tr.delete(innerStart, innerEnd)
      tr.insert(tr.mapping.map(liEnd), inner.content) // 항목 바로 뒤 형제로(같은 목록 안)
      dispatch(tr)
      return true
    }).run()
  }
  // 내어쓰기: 바로 위 형제 항목이 있으면 하위 항목들을 그 항목 밑으로 먼저 넘긴다
  const idx = $f.index(d - 1)
  if (idx > 0) {
    const list = $f.node(d - 1)
    const prev = list.child(idx - 1)
    const liStart = $f.before(d), liEnd = $f.after(d)
    const prevEnd = liStart // 바로 위 형제 항목의 끝 = 이 항목의 시작
    const nestedEnd = liEnd - 1, nestedStart = nestedEnd - nested.nodeSize
    editor.chain().command(({ tr, dispatch }) => {
      if (!dispatch) return true
      tr.delete(nestedStart, nestedEnd)
      const prevLast = prev.lastChild
      if (prevLast && prevLast.type === nested.type && prev.childCount > 1) tr.insert(prevEnd - 2, nested.content) // 위 항목의 하위 목록 끝에 이어 붙임
      else tr.insert(prevEnd - 1, nested) // 위 항목에 하위 목록이 없으면 통째로
      dispatch(tr)
      return true
    }).run()
  }
  return run()
}

export function handleListKeymapWorkaround(editor: Editor, e: KeyboardEvent): boolean {
  if (e.key === 'Backspace' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (removeEmptyListItemOnBackspace(editor)) return true
    if (spliceNestedListOnBackspace(editor)) return true
    if (outdentEmptyContinuationOnBackspace(editor)) return true
  }
  if (e.key === 'Delete' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (pullAncestorSiblingOnDelete(editor)) return true
    if (mergeNextParagraphOnDelete(editor)) return true
  }
  return false
}
