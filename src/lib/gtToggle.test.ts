import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { BASE_TIPTAP_EXTENSIONS, ToggleInputRules } from './tiptapExtensions'

// "> " 입력 → 토글 (2026-12-03: 토글 입력을 안 켠 화면에서 아무것도 안 생기던 문제)
function typeAt(ed: Editor, text: string) {
  for (const ch of text) {
    const { from, to } = ed.state.selection
    const handled = ed.view.someProp('handleTextInput', f => f(ed.view, from, to, ch, () => ed.state.tr.insertText(ch, from, to)))
    if (!handled) ed.view.dispatch(ed.state.tr.insertText(ch, from, to))
  }
}
function run(extensions: typeof BASE_TIPTAP_EXTENSIONS, content: string, pos: number) {
  const ed = new Editor({ extensions, content })
  ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, pos)))
  typeAt(ed, '> ')
  const html = ed.getHTML()
  ed.destroy()
  return html
}

describe('"> " 토글', () => {
  it('기본 편집기(토글 입력 끔)에서도 토글', () => {
    const html = run(BASE_TIPTAP_EXTENSIONS, '<p></p>', 1)
    expect(html).toContain("<details")
    expect(html).not.toContain('<blockquote')
  })
  it('토글 입력 켠 편집기에서 토글', () => {
    const html = run([...BASE_TIPTAP_EXTENSIONS, ToggleInputRules], '<p>앞줄</p><p></p>', 5)
    expect(html).toContain("<details")
    expect(html).not.toContain('<blockquote')
  })
  it('제목 줄도 토글', () => {
    const html = run(BASE_TIPTAP_EXTENSIONS, '<h2></h2>', 1)
    expect(html).toContain("<details")
  })
})
