'use client'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { buttonVariants } from '@/components/ui/button'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { Icons } from '@/components/common/icons'
import { debounce } from 'lodash-es'

import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Editor } from '@/components/dashboard/editor'
import dayjs from 'dayjs'
import { InputTag } from '@/components/ui/input-tag'
import { useRequest } from 'ahooks'
import Modal from '@/components/common/modal'
import { toast } from '@/components/ui/use-toast'
import http from '@/lib/http'
import { useAutoSaveDraft } from '@/hooks/use-auto-save-draft'
import { type DraftSnapshotContent } from '@/lib/draft-snapshot'

interface EditorProps {
  params: { cid: string }
}

interface Category {
  name: string
  slug: string
  description: string
}

// 编辑器可编辑草稿状态：仅保留编辑页真正读写的字段
interface EditorDraft {
  cid?: number
  title?: string | null
  slug?: string
  text?: string | null
  category?: string | null
  tags?: string[]
  updatedAt?: string | Date | null
}

// 编辑器加载的文章状态（含服务端草稿引用）
interface EditorPost {
  cid?: number
  status?: string | null
  updatedAt?: string | Date | null
  draft?: (EditorDraft & { slug?: string | null }) | null
}

// 从编辑态中提取可保存/可快照的内容字段
const buildContent = (draft: EditorDraft): DraftSnapshotContent => ({
  title: draft?.title ?? null,
  slug: draft?.slug,
  text: draft?.text ?? null,
  category: draft?.category ?? null,
  tags: draft?.tags ?? []
})

const EditorPage: React.FC<EditorProps> = ({ params }) => {
  const [post, setPost] = useState<EditorPost>({})
  const [draft, setDraft] = useState<EditorDraft>({})
  const [confirmModalVisible, setConfirmModalVisible] = useState(false)
  const [categories, setCategories] = useState<Category[]>([])
  const [publishLoading, setPublishLoading] = useState(false)
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const publishInProgress = useRef(false)
  const translationRevision = useRef(0)

  const content = useMemo(() => buildContent(draft), [draft])
  const enabled = Boolean(draft.slug)

  const onDraftCreated = useCallback((newCid: number) => {
    setDraft((d) => (d.cid === newCid ? d : { ...d, cid: newCid }))
    setPost((p) => (p?.draft?.cid === newCid
      ? p
      : { ...p, draft: { ...(p?.draft ?? {}), cid: newCid } }))
  }, [])

  const {
    status: saveStatus,
    lastSavedAt,
    retry,
    initSavedAt,
    publishLatest,
    clearSnapshot,
    recoverySnapshot,
    detectRecovery,
    applyRecovery,
    discardRecovery
  } = useAutoSaveDraft({
    cid: params.cid,
    content,
    enabled,
    onDraftCreated
  })

  const getData = useCallback(async () => {
    const res = await http.get<EditorPost & { draft?: (EditorDraft & { slug?: string | null }) | null }>(`/api/post/${params.cid}`)
    setPost(res)
    const editable: EditorDraft = res.draft?.cid
      ? { ...res.draft, slug: (res.draft.slug ?? '').slice(1) }
      : res
    const loadedContent = buildContent(editable)
    initSavedAt(editable.updatedAt ? new Date(editable.updatedAt) : null, loadedContent)
    setDraft(editable)
    return {
      content: loadedContent,
      updatedAt: editable.updatedAt ? new Date(editable.updatedAt).getTime() : 0
    }
  }, [params.cid, initSavedAt])

  const {
    run: deleteDraft,
    loading: deleteDraftLoading
  } = useRequest(async () => {
    if (!publishInProgress.current && !needsRefresh && post.cid !== draft.cid) {
      await http.del(`/api/post/${post.cid}/draft`)
      clearSnapshot()
      await getData()
    }
  }, {
    manual: true
  })

  const translateTitle = useMemo(() => debounce((title: string) => {
    const revision = translationRevision.current
    void http.get<{ text?: string }>('/api/utils/translate', { q: title }).then(res => {
      if (revision !== translationRevision.current || !res?.text) return
      const slug = res.text.replaceAll(' ', '-').toLowerCase()
      setDraft(d => d.title === title ? { ...d, slug } : d)
    }).catch(() => {})
  }, 1000), [])

  useEffect(() => () => {
    translateTitle.cancel()
    translationRevision.current++
  }, [translateTitle, params.cid])

  const publish = async (): Promise<void> => {
    const cid = post.cid
    if (!cid || publishInProgress.current || needsRefresh || deleteDraftLoading) return
    if (!content.category || !content.slug?.trim()) {
      toast({ title: !content.category ? '请选择分类' : '请输入 Slug', variant: 'destructive' })
      return
    }

    publishInProgress.current = true
    setPublishLoading(true)
    translateTitle.cancel()
    translationRevision.current++
    try {
      let draftSaved = false
      try {
        await publishLatest(content, async () => {
          draftSaved = true
          await http.post(`/api/post/${cid}/publish`)
        })
      } catch (error) {
        if (!draftSaved) {
          toast({ title: '草稿保存失败，未发布', variant: 'destructive' })
        } else if (error instanceof Error && 'status' in error) {
          toast({ title: '发布失败，草稿已保存，可以重试', variant: 'destructive' })
        } else {
          setNeedsRefresh(true)
          toast({ title: '发布结果未确认，请刷新编辑器核对', variant: 'destructive' })
        }
        return
      }

      try {
        await getData()
        toast({ title: '发布成功', variant: 'success' })
      } catch {
        setNeedsRefresh(true)
        toast({ title: '已发布，请刷新编辑器', variant: 'success' })
      }
    } finally {
      publishInProgress.current = false
      setPublishLoading(false)
    }
  }

  const editingLocked = publishLoading || needsRefresh
  const lockEditorFields = useCallback((element: HTMLDivElement | null) => {
    if (element) element.inert = editingLocked
  }, [editingLocked])

  // 初始化：加载文章与分类，并检测本地是否存在更新的未保存快照
  useEffect(() => {
    void (async () => {
      const server = await getData()

      void http.get<Category[]>('/api/category').then(res => {
        setCategories(res)
      }).catch(() => {})

      detectRecovery(server)
    })()
  }, [params.cid])

  const onApplyRecovery = useCallback(() => {
    const recovered = applyRecovery()
    if (!recovered) return
    setDraft((d) => ({
      ...d,
      title: recovered.title,
      slug: recovered.slug,
      text: recovered.text,
      category: recovered.category,
      tags: recovered.tags ?? []
    }))
  }, [applyRecovery])

  // 保存状态文案
  const renderSaveStatus = (): React.ReactNode => {
    if (saveStatus === 'saving') {
      return <span className="text-sm text-muted-foreground">保存中…</span>
    }
    if (saveStatus === 'error') {
      return (
        <button
          type="button"
          onClick={retry}
          disabled={editingLocked}
          className="text-sm text-destructive underline underline-offset-2"
        >
          保存失败，点击重试
        </button>
      )
    }
    if (lastSavedAt) {
      return (
        <span className="text-sm text-muted-foreground">
          保存于 {dayjs(lastSavedAt).format('YY.M.DD HH:mm')}
        </span>
      )
    }
    return null
  }

  return (
    <div className="px-10 h-full">
      <div className="flex w-full items-center justify-between pt-1">
        <div className="flex items-center space-x-10">
          <Link
            href="/dashboard"
            className={cn(buttonVariants({ variant: 'ghost' }))}
          >
            <>
              <Icons.chevronLeft className="mr-2 h-4 w-4"/>
              Back
            </>
          </Link>
          <p className="text-sm text-muted-foreground">
            {(post?.draft?.cid != null || post.status !== 'publish') ? '草稿' : '已发布'}
          </p>
          {renderSaveStatus()}
        </div>
        <div className="flex gap-5">
          <div>
            <Select disabled={editingLocked} value={draft.category ?? undefined} onValueChange={(value) => {
              setDraft((post) => ({
                ...post,
                category: value
              }))
            }}>
              <SelectTrigger>
                <SelectValue placeholder="Category"/>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {categories.map(category => {
                    return <SelectItem className="cursor-pointer" key={category.slug}
                                       value={category.slug}>{category.name}</SelectItem>
                  })}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          {
            post.cid !== draft.cid && <button disabled={editingLocked} type="submit" onClick={() => {
              setConfirmModalVisible(true)
            }} className={cn(buttonVariants({ variant: 'secondary' }))}>
              {deleteDraftLoading && (
                <Icons.spinner className="mr-2 h-4 w-4 animate-spin"/>
              )}
              <span>删除草稿</span>
            </button>
          }

          {
            (post?.draft?.cid != null || post.status !== 'publish')
              ? <button disabled={editingLocked || deleteDraftLoading || !post.cid}
                        type="submit" className={cn(buttonVariants())}
                        onClick={() => {
                          void publish()
                        }}
              >
                {publishLoading && (
                  <Icons.spinner className="mr-2 h-4 w-4 animate-spin"/>
                )}
                <span>发布</span>
              </button>
              : null
          }

        </div>
      </div>
      <div ref={lockEditorFields} className="py-4 gap-3 flex flex-col">
        <Input
          id="title"
          placeholder="标题"
          value={draft?.title ?? ''}
          onChange={(e) => {
            const title = e.target.value
            setDraft({
              ...draft,
              title
            })
            translateTitle(title)
          }}
        />
        <Input placeholder="Slug" value={draft.slug} onChange={(e) => {
          setDraft({
            ...draft,
            slug: e.target.value
          })
        }}/>
        <InputTag placeholder="请输入标签" value={draft?.tags ?? []} onChange={(value) => {
          setDraft({
            ...draft,
            tags: value
          })
        }}/>
      </div>
      <div ref={lockEditorFields} className="flex min-w-full w-full flex-1 py-4 gap-4">
        <Editor className="w-full min-w-full h-full focus:outline-0 min-h-[25rem]" value={draft.text ?? ''}
                onChange={(value) => {
                  setDraft((draft) => ({
                    ...draft,
                    text: value
                  }))
                }}/>
      </div>
      <Modal okButtonProps={{ variant: 'destructive' }} visible={confirmModalVisible}
             onVisibleChange={setConfirmModalVisible}
             onOk={() => {
               deleteDraft()
             }}>
        确认删除草稿？
      </Modal>
      <Modal
        title="检测到未保存内容"
        visible={recoverySnapshot !== null}
        onVisibleChange={(visible) => {
          if (!visible) discardRecovery()
        }}
        onCancel={discardRecovery}
        onOk={onApplyRecovery}
      >
        本地存在一份比服务端更新的未保存内容，是否恢复？选择“取消”将丢弃本地内容。
      </Modal>
    </div>
  )
}

export default EditorPage
