'use client'

import { useEffect, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MeetingNoteRow } from '@/lib/meetingNotes'

// 고정회의(반복일정) "안건" 메모 칸 자동저장 — 홈·일정 탭 공용(2026-12-02).
// 입력이 멈추고 1.5초 뒤 그날 회의록의 사전 메모(meeting_notes, is_prep=true)로 저장하고,
// 이후엔 같은 행을 고쳐 쓴다. 회의록이 아직 없으면 먼저 만든다. 다 지우면 그 사전 메모를
// 지운다. finish(Ctrl+Enter)는 마무리 — 칸을 비우고 다음 입력은 새 사전 메모가 된다.
// 화면을 떠나거나 탭이 가려지면 기다리던 저장을 바로 실행하고, 실패하면 5초 뒤 재시도한다.
// 저장은 한 번에 하나씩 순서대로(chain) 실행한다.

export interface PrepMemoSchedule { title: string; category?: string | null }
interface MeetingLike { id: string; title: string; meeting_date: string | null }

interface Options<M extends MeetingLike> {
  supabase: SupabaseClient
  /** 지금 화면이 알고 있는 회의록 목록(최신 값) — 그날 같은 제목 회의록이 있으면 그걸 쓴다 */
  getMeetings: () => M[]
  /** 새로 만든 회의록을 화면 목록에 반영 */
  onMeetingCreated: (m: M) => void
  /** 마무리한 사전 메모를 화면 목록에 반영 */
  onPrepFinished: (meetingId: string, row: MeetingNoteRow) => void
  meetingSelect?: string
}

export function usePrepMemoAutosave<M extends MeetingLike>(opts: Options<M>) {
  const [texts, setTexts]   = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [saved, setSaved]   = useState<Record<string, boolean>>({})

  const optsRef   = useRef(opts)
  optsRef.current = opts
  const textsRef  = useRef<Record<string, string>>({})
  const rowRef    = useRef<Record<string, { noteId: string | null; meetingId: string | null; row: MeetingNoteRow | null }>>({})
  const ctxRef    = useRef<Record<string, { schedule: PrepMemoSchedule; date: string }>>({})
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const chainRef  = useRef<Promise<boolean>>(Promise.resolve(true))

  function sync(key: string): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const ctx = ctxRef.current[key]
      if (!ctx) return true
      const { supabase, getMeetings, onMeetingCreated, meetingSelect } = optsRef.current
      const { schedule, date } = ctx
      const text = (textsRef.current[key] ?? '').trim()
      const st = rowRef.current[key] ?? { noteId: null, meetingId: null, row: null }
      rowRef.current[key] = st
      const now = new Date().toISOString()
      if (!text) {
        if (!st.noteId) return true
        const { error } = await supabase.from('meeting_notes').delete().eq('id', st.noteId)
        if (error) return false
        st.noteId = null; st.row = null
        return true
      }
      setSaving(p => ({ ...p, [key]: true }))
      try {
        if (!st.meetingId) {
          const existing = getMeetings().find(m => m.title === schedule.title && m.meeting_date?.startsWith(date))
          if (existing) st.meetingId = existing.id
          else {
            const { data, error } = await supabase.from('meetings')
              .insert({ title: schedule.title, meeting_date: date, category: schedule.category ?? '기타' })
              .select(meetingSelect ?? '*').single()
            if (error || !data) return false
            onMeetingCreated(data as unknown as M)
            st.meetingId = (data as unknown as M).id
          }
        }
        if (!st.noteId) {
          const { data, error } = await supabase.from('meeting_notes').insert({
            meeting_id: st.meetingId, title: '사전 메모', content: text, is_prep: true, created_at: now, updated_at: now,
          }).select('*').single()
          if (error || !data) return false
          st.noteId = (data as MeetingNoteRow).id; st.row = data as MeetingNoteRow
        } else {
          // created_at도 같이 갱신 — 작성 중 메모가 "수정됨"으로 보이지 않게(wasEdited)
          const { data, error } = await supabase.from('meeting_notes')
            .update({ content: text, created_at: now, updated_at: now }).eq('id', st.noteId).select('*').single()
          if (error || !data) return false
          st.row = data as MeetingNoteRow
        }
        setSaved(p => ({ ...p, [key]: true }))
        setTimeout(() => setSaved(p => ({ ...p, [key]: false })), 2500)
        return true
      } finally {
        setSaving(p => ({ ...p, [key]: false }))
      }
    }
    const next = chainRef.current.then(run, run).then(ok => {
      if (!ok) {
        clearTimeout(timersRef.current[key])
        timersRef.current[key] = setTimeout(() => { delete timersRef.current[key]; void sync(key) }, 5000)
      }
      return ok
    })
    chainRef.current = next
    return next
  }

  function change(key: string, schedule: PrepMemoSchedule, date: string, value: string) {
    setTexts(p => ({ ...p, [key]: value }))
    textsRef.current = { ...textsRef.current, [key]: value }
    ctxRef.current[key] = { schedule, date }
    clearTimeout(timersRef.current[key])
    timersRef.current[key] = setTimeout(() => { delete timersRef.current[key]; void sync(key) }, 1500)
  }

  async function finish(key: string, schedule: PrepMemoSchedule, date: string) {
    if (!(textsRef.current[key] ?? '').trim()) return
    ctxRef.current[key] = { schedule, date }
    clearTimeout(timersRef.current[key]); delete timersRef.current[key]
    const ok = await sync(key)
    const st = rowRef.current[key]
    if (!ok || !st?.row || !st.meetingId) return
    optsRef.current.onPrepFinished(st.meetingId, st.row)
    st.noteId = null; st.row = null
    setTexts(p => ({ ...p, [key]: '' }))
    textsRef.current = { ...textsRef.current, [key]: '' }
  }

  useEffect(() => {
    function flushAll() {
      for (const k of Object.keys(timersRef.current)) {
        clearTimeout(timersRef.current[k]); delete timersRef.current[k]
        void sync(k)
      }
    }
    function onVisibility() { if (document.visibilityState === 'hidden') flushAll() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => { document.removeEventListener('visibilitychange', onVisibility); flushAll() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { texts, saving, saved, change, finish }
}
