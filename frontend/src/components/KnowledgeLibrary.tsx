import {
  BookOpen,
  ClipboardPaste,
  FileUp,
  Link2,
  Loader2,
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  deleteKnowledgeDocument,
  importKnowledgeUrl,
  ingestKnowledgeFile,
  saveKnowledgeText,
  searchKnowledge,
  uploadFile,
} from '../api'
import type { KnowledgeChunk, KnowledgeDocument, KnowledgeSourceType } from '../types'

interface KnowledgeLibraryProps {
  documents: KnowledgeDocument[]
  onDocumentsChange: (documents: KnowledgeDocument[]) => void
}

type ImportMode = 'local' | 'link' | 'paste'
type Provider = 'feishu' | 'tencent' | 'other'

const MAX_BYTES = 2 * 1024 * 1024 * 1024
const DOCUMENT_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.log',
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.csv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.html',
  '.htm',
]

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function sourceLabel(sourceType: KnowledgeSourceType): string {
  if (sourceType === 'local_file') return '本地文档'
  if (sourceType === 'feishu') return '飞书文档'
  if (sourceType === 'tencent') return '腾讯文档'
  if (sourceType === 'link') return '在线链接'
  return '粘贴正文'
}

function isDocumentFile(file: File): boolean {
  const name = file.name.toLowerCase()
  return DOCUMENT_EXTENSIONS.some((extension) => name.endsWith(extension))
}

export function KnowledgeLibrary({
  documents,
  onDocumentsChange,
}: KnowledgeLibraryProps) {
  const [mode, setMode] = useState<ImportMode>('local')
  const [provider, setProvider] = useState<Provider>('feishu')
  const [localFile, setLocalFile] = useState<File | null>(null)
  const [uploadedBytes, setUploadedBytes] = useState(0)
  const [linkUrl, setLinkUrl] = useState('')
  const [linkTitle, setLinkTitle] = useState('')
  const [pasteTitle, setPasteTitle] = useState('')
  const [pasteContent, setPasteContent] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'all' | KnowledgeSourceType>('all')
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchResults, setSearchResults] = useState<KnowledgeChunk[] | null>(null)
  const [searchedKeyword, setSearchedKeyword] = useState('')

  const totalChunks = useMemo(
    () => documents.reduce((sum, item) => sum + (item.chunk_count || 0), 0),
    [documents],
  )
  const totalChars = useMemo(
    () => documents.reduce((sum, item) => sum + (item.char_count || 0), 0),
    [documents],
  )
  const sourceCounts = useMemo(() => {
    const counts = new Map<KnowledgeSourceType, number>()
    for (const doc of documents) {
      counts.set(doc.source_type, (counts.get(doc.source_type) ?? 0) + 1)
    }
    return Array.from(counts.entries())
  }, [documents])
  const filteredDocuments = useMemo(() => {
    const keyword = searchQuery.trim().toLowerCase()
    return documents.filter((doc) => {
      if (sourceFilter !== 'all' && doc.source_type !== sourceFilter) return false
      if (!keyword) return true
      return doc.title.toLowerCase().includes(keyword)
    })
  }, [documents, searchQuery, sourceFilter])

  const handleSnippetSearch = async () => {
    const keyword = searchQuery.trim()
    if (!keyword || searching) return
    setSearching(true)
    setSearchError('')
    try {
      const hits = await searchKnowledge(keyword, 12)
      setSearchResults(hits)
      setSearchedKeyword(keyword)
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : '原文检索失败。')
    } finally {
      setSearching(false)
    }
  }

  const clearSearch = () => {
    setSearchQuery('')
    setSearchError('')
    setSearchResults(null)
    setSearchedKeyword('')
  }

  const addDocument = (doc: KnowledgeDocument) => {
    onDocumentsChange([
      doc,
      ...documents.filter((item) => item.doc_id !== doc.doc_id),
    ])
  }

  const chooseLocalFile = (candidate: File | null) => {
    if (!candidate) return
    if (!isDocumentFile(candidate)) {
      setError('请选择 TXT / Markdown / PDF / DOCX / PPTX / XLSX / HTML 等文档。')
      return
    }
    if (candidate.size > MAX_BYTES) {
      setError('文件超过当前 2GB 上限。')
      return
    }
    setError('')
    setLocalFile(candidate)
    setUploadedBytes(0)
  }

  const handleLocalImport = async () => {
    if (!localFile || busy) return
    setBusy(`local:${localFile.name}`)
    setError('')
    try {
      const uploaded = await uploadFile(localFile, ({ uploaded }) =>
        setUploadedBytes(uploaded),
      )
      const doc = await ingestKnowledgeFile(uploaded.file_id)
      addDocument(doc)
      setLocalFile(null)
      setUploadedBytes(0)
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : '文档导入失败。')
    } finally {
      setBusy(null)
    }
  }

  const handleLinkImport = async () => {
    if (!linkUrl.trim() || busy) return
    setBusy('link')
    setError('')
    try {
      const doc = await importKnowledgeUrl({
        url: linkUrl.trim(),
        title: linkTitle.trim(),
        source_type: provider,
      })
      addDocument(doc)
      setLinkUrl('')
      setLinkTitle('')
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : '链接导入失败。')
    } finally {
      setBusy(null)
    }
  }

  const handlePasteImport = async () => {
    if (!pasteTitle.trim() || !pasteContent.trim() || busy) return
    setBusy('paste')
    setError('')
    try {
      const doc = await saveKnowledgeText({
        title: pasteTitle.trim(),
        content: pasteContent.trim(),
        source_type: provider === 'other' ? 'paste' : provider,
        source_url: '',
      })
      addDocument(doc)
      setPasteTitle('')
      setPasteContent('')
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : '正文导入失败。')
    } finally {
      setBusy(null)
    }
  }

  const handleDelete = async (docId: string) => {
    try {
      await deleteKnowledgeDocument(docId)
      onDocumentsChange(documents.filter((item) => item.doc_id !== docId))
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : '删除文档失败。')
    }
  }

  const progressPercent = localFile
    ? Math.min(100, Math.round((uploadedBytes / localFile.size) * 100))
    : 0

  const formatTotalWords = (chars: number): string => {
    if (chars >= 10000) return `${Math.round(chars / 1000)}k`
    if (chars >= 1000) return `${(chars / 1000).toFixed(1)}k`
    return String(chars)
  }

  return (
    <div className="grid gap-5 lg:grid-cols-[360px_minmax(0,1fr)]">
      <aside className="space-y-4">
        <div className="grid grid-cols-3 gap-2.5">
          <div className="tool-card !p-3.5 text-center">
            <p className="text-lg font-bold tabular-nums text-stone-900">{documents.length}</p>
            <p className="mt-0.5 text-xs text-stone-500">文档总数</p>
          </div>
          <div className="tool-card !p-3.5 text-center">
            <p className="text-lg font-bold tabular-nums text-stone-900">{totalChunks}</p>
            <p className="mt-0.5 text-xs text-stone-500">知识分段</p>
          </div>
          <div className="tool-card !p-3.5 text-center">
            <p className="text-lg font-bold tabular-nums text-stone-900">
              {formatTotalWords(totalChars)}
            </p>
            <p className="mt-0.5 text-xs text-stone-500">总字数</p>
          </div>
        </div>

        <section className="tool-card">
          <div className="flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-base font-semibold text-stone-900">
              <BookOpen className="size-5 text-amber-700" aria-hidden="true" />
              导入知识资料
            </h2>
            <span className="rounded-full bg-[#f2eee6] px-2.5 py-0.5 text-xs font-medium text-stone-500">
              支持 2GB
            </span>
          </div>

      <div className="mt-4 grid grid-cols-3 gap-2 rounded-lg bg-zinc-100 p-1">
        <button
          type="button"
          onClick={() => setMode('local')}
          className={`rounded-md px-2 py-2 text-sm font-semibold ${
            mode === 'local'
              ? 'bg-white text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-700'
          }`}
        >
          本地文档
        </button>
        <button
          type="button"
          onClick={() => setMode('link')}
          className={`rounded-md px-2 py-2 text-sm font-semibold ${
            mode === 'link'
              ? 'bg-white text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-700'
          }`}
        >
          文档链接
        </button>
        <button
          type="button"
          onClick={() => setMode('paste')}
          className={`rounded-md px-2 py-2 text-sm font-semibold ${
            mode === 'paste'
              ? 'bg-white text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-700'
          }`}
        >
          粘贴正文
        </button>
      </div>

      {mode !== 'local' && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setProvider('feishu')}
            className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
              provider === 'feishu'
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : 'border-zinc-200 bg-white text-zinc-600'
            }`}
          >
            飞书
          </button>
          <button
            type="button"
            onClick={() => setProvider('tencent')}
            className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
              provider === 'tencent'
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : 'border-zinc-200 bg-white text-zinc-600'
            }`}
          >
            腾讯
          </button>
          <button
            type="button"
            onClick={() => setProvider('other')}
            className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
              provider === 'other'
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : 'border-zinc-200 bg-white text-zinc-600'
            }`}
          >
            其他
          </button>
        </div>
      )}

      {mode === 'local' && (
        <div className="mt-4 space-y-3">
          <label className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 p-4 text-center">
            <UploadCloud className="size-7 text-zinc-400" aria-hidden="true" />
            <span className="text-sm font-semibold text-zinc-800">
              {localFile ? localFile.name : '选择知识库文档'}
            </span>
            <span className="text-xs text-zinc-500">
              PDF / DOCX / PPTX / XLSX / MD / HTML，单文件最大 2GB
            </span>
            <input
              type="file"
              className="sr-only"
              accept={DOCUMENT_EXTENSIONS.join(',')}
              onChange={(event) => chooseLocalFile(event.target.files?.[0] ?? null)}
            />
          </label>

          {localFile && (
            <>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-zinc-200"
                role="progressbar"
                aria-valuenow={progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <button
                type="button"
                className="primary-btn w-full"
                onClick={handleLocalImport}
                disabled={Boolean(busy)}
              >
                {busy?.startsWith('local:') ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <FileUp className="size-4" aria-hidden="true" />
                )}
                {busy?.startsWith('local:')
                  ? `导入中 ${formatBytes(uploadedBytes)}`
                  : '导入并解析'}
              </button>
            </>
          )}
        </div>
      )}

      {mode === 'link' && (
        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="knowledge-url" className="field-label">
              公开链接
            </label>
            <input
              id="knowledge-url"
              className="text-input"
              value={linkUrl}
              onChange={(event) => setLinkUrl(event.target.value)}
              placeholder="https://example.feishu.cn/docx/..."
            />
          </div>
          <div>
            <label htmlFor="knowledge-link-title" className="field-label">
              显示名称
            </label>
            <input
              id="knowledge-link-title"
              className="text-input"
              value={linkTitle}
              onChange={(event) => setLinkTitle(event.target.value)}
              placeholder="可选，不填则使用页面标题或域名"
            />
          </div>
          <button
            type="button"
            className="primary-btn w-full"
            onClick={handleLinkImport}
            disabled={!linkUrl.trim() || Boolean(busy)}
          >
            {busy === 'link' ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Link2 className="size-4" aria-hidden="true" />
            )}
            {busy === 'link' ? '导入中' : '导入链接'}
          </button>
          <p className="text-xs leading-5 text-zinc-500">
            链接需为公开可访问的 HTTPS 页面；需要登录或动态渲染的飞书/腾讯文档请改用粘贴正文。
          </p>
        </div>
      )}

      {mode === 'paste' && (
        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="knowledge-paste-title" className="field-label">
              文档名称
            </label>
            <input
              id="knowledge-paste-title"
              className="text-input"
              value={pasteTitle}
              onChange={(event) => setPasteTitle(event.target.value)}
              placeholder="例如：接口自动化测试规范"
            />
          </div>
          <div>
            <label htmlFor="knowledge-paste-content" className="field-label">
              正文
            </label>
            <textarea
              id="knowledge-paste-content"
              className="text-input min-h-36"
              value={pasteContent}
              onChange={(event) => setPasteContent(event.target.value)}
              placeholder="粘贴飞书、腾讯文档或本地知识库中的正文。"
            />
          </div>
          <button
            type="button"
            className="primary-btn w-full"
            onClick={handlePasteImport}
            disabled={!pasteTitle.trim() || !pasteContent.trim() || Boolean(busy)}
          >
            {busy === 'paste' ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <ClipboardPaste className="size-4" aria-hidden="true" />
            )}
            {busy === 'paste' ? '导入中' : '保存到知识库'}
          </button>
        </div>
      )}

          {error && <p className="mt-3 text-sm leading-5 text-red-600">{error}</p>}
          <p className="mt-4 rounded-lg bg-zinc-50 px-3 py-2.5 text-xs leading-5 text-zinc-500">
            提示：右侧可实时筛选标题，或点「搜原文片段」跨全部资料检索命中段落。
          </p>
        </section>
      </aside>

      <div className="min-w-0 space-y-4">
        <section className="tool-card space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[220px] flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-400"
                aria-hidden="true"
              />
              <input
                type="text"
                className="text-input pl-9"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && searchQuery.trim()) {
                    event.preventDefault()
                    void handleSnippetSearch()
                  }
                }}
                placeholder="筛选标题，或输入关键词后点「搜原文片段」（如：分块、RAG、幻觉）"
              />
            </div>
            <button
              type="button"
              className="primary-btn shrink-0 whitespace-nowrap"
              onClick={() => void handleSnippetSearch()}
              disabled={!searchQuery.trim() || searching}
            >
              {searching ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <Search className="size-4" aria-hidden="true" />
              )}
              {searching ? '检索中' : '搜原文片段'}
            </button>
            {(searchQuery || searchResults !== null) && (
              <button
                type="button"
                className="secondary-btn shrink-0 whitespace-nowrap"
                onClick={clearSearch}
              >
                <X className="size-4" aria-hidden="true" />
                清空
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => setSourceFilter('all')}
                className={`rounded-full px-3 py-1 font-medium transition ${
                  sourceFilter === 'all'
                    ? 'bg-stone-900 text-stone-50'
                    : 'border border-stone-200 bg-[#f2eee6] text-stone-600 hover:bg-stone-200/70'
                }`}
              >
                全部 ({documents.length})
              </button>
              {sourceCounts.map(([type, count]) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => setSourceFilter(type)}
                  className={`rounded-full px-3 py-1 font-medium transition ${
                    sourceFilter === type
                      ? 'bg-stone-900 text-stone-50'
                      : 'border border-stone-200 bg-[#f2eee6] text-stone-600 hover:bg-stone-200/70'
                  }`}
                >
                  {sourceLabel(type)} ({count})
                </button>
              ))}
            </div>
            <span className="text-xs text-zinc-500">
              当前显示 {filteredDocuments.length} / {documents.length} 份
            </span>
          </div>
          {searchError && <p className="text-sm text-red-600">{searchError}</p>}
        </section>

        {searchResults !== null && (
          <section className="space-y-2.5 rounded-2xl border border-amber-700/20 bg-amber-700/[0.045] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-amber-900">
                「{searchedKeyword}」原文片段命中（{searchResults.length} 段）
              </h3>
              <button
                type="button"
                className="text-xs font-medium text-amber-800 hover:underline"
                onClick={() => setSearchResults(null)}
              >
                收起结果
              </button>
            </div>
            {searchResults.length === 0 ? (
              <p className="rounded-xl border border-stone-200 bg-[#fffdf9] p-4 text-center text-sm text-stone-500">
                未找到包含「{searchedKeyword}」的原文片段，可以换个关键词重试。
              </p>
            ) : (
              <div className="space-y-2">
                {searchResults.map((hit) => (
                  <article
                    key={hit.chunk_id}
                    className="space-y-1.5 rounded-xl border border-stone-200/80 bg-[#fffdf9] p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-stone-900">{hit.title}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="rounded-full bg-[#f2eee6] px-2 py-0.5 text-stone-600">
                          {sourceLabel(hit.source_type)}
                        </span>
                        <span className="rounded-full bg-amber-700/10 px-2 py-0.5 font-mono text-amber-800">
                          score {hit.score.toFixed(2)}
                        </span>
                      </div>
                    </div>
                    <p className="line-clamp-4 text-xs leading-5 text-stone-600">{hit.text}</p>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {filteredDocuments.length > 0 ? (
          <ul className="grid gap-3 md:grid-cols-2">
            {filteredDocuments.map((doc) => (
              <li
                key={doc.doc_id}
                className="tool-card flex items-start justify-between gap-3 !p-4 hover:border-amber-700/35"
              >
                <div className="min-w-0 space-y-1.5">
                  <p className="break-words text-sm font-semibold leading-snug text-stone-900">
                    {doc.title}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-stone-500">
                    <span className="rounded-full bg-[#f2eee6] px-2 py-0.5 text-stone-600">
                      {sourceLabel(doc.source_type)}
                    </span>
                    <span className="tabular-nums">{doc.chunk_count} 段</span>
                    <span>·</span>
                    <span className="tabular-nums">
                      {Math.max(1, Math.round(doc.char_count / 1000))}k 字
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="shrink-0 rounded-lg p-1.5 text-stone-400 transition hover:bg-red-50 hover:text-red-600"
                  onClick={() => handleDelete(doc.doc_id)}
                  aria-label={`删除 ${doc.title}`}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center text-sm text-zinc-500">
            {documents.length === 0
              ? '知识库暂无文档，请先在左侧导入资料。'
              : '没有标题匹配的文档，可点上方「搜原文片段」跨全部文档检索。'}
          </div>
        )}
      </div>
    </div>
  )
}
