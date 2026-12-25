import {
  AlertTriangle,
  AudioLines,
  BrainCircuit,
  ClipboardPaste,
  FileText,
  GraduationCap,
  Loader2,
  Mic,
  MessagesSquare,
  NotebookPen,
  Play,
  RotateCcw,
  Settings,
  BookOpen,
  BookOpenCheck,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  analyze,
  cancelTranscriptionJob,
  createTranscriptionJob,
  generateResumeAdvice,
  getActiveResume,
  getLlmConfig,
  getQuizProgress,
  listKnowledgeDocuments,
  listMistakes,
  loadResumeAdvice,
  pollJob,
  getReviewDashboard,
  isAbortError,
  searchKnowledge,
} from './api'
import { ChunkedUploader } from './components/ChunkedUploader'
import { ExpressionDrill } from './components/ExpressionDrill'
import { KnowledgeLibrary } from './components/KnowledgeLibrary'
import { MistakeBook } from './components/MistakeBook'
import { MockInterview } from './components/MockInterview'
import { ModelSettings } from './components/ModelSettings'
import { QuizResult } from './components/QuizResult'
import { QuizRunner } from './components/QuizRunner'
import { QuizSetup } from './components/QuizSetup'
import { ReportView } from './components/ReportView'
import { ResumeManager } from './components/ResumeManager'
import { ResumeAdvisor } from './components/ResumeAdvisor'
import { TargetJobCard } from './components/TargetJobCard'
import { WrongReviewPage } from './components/WrongReviewPage'
import { Stepper } from './components/Stepper'
import type {
  AnalysisReport,
  JobState,
  KnowledgeDocument,
  MistakeItem,
  QuizAttempt,
  QuizPaper,
  QuizProgress,
  ResumeAdvice,
  ResumeRecord,
  LlmConfig,
  ReviewDashboard,
} from './types'

type Phase = 'input' | 'analyzing' | 'report'
type InputMode = 'upload' | 'paste' | 'live'
type WorkspaceView = 'practice' | 'quiz' | 'review' | 'expression' | 'knowledge'
type QuizPhase = 'setup' | 'running' | 'result'

interface UploadedFile {
  id: string
  name: string
  size: number
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const EXPRESSION_ROLE_HINTS = {
  aiTest: [
    'ai测试', 'ai 代码审计', 'ai代码审计', 'ai缺陷', 'ai辅助用例', 'ai用例',
    'ai提效', 'ai落地', 'ai替代', '幻觉', '智能体测试', 'agent应用测试',
    'prompt注入', '评测体系', '黄金标准集',
  ],
  aiApp: [
    'ai应用', '大模型应用', 'llm应用', 'agent应用', 'agent开发', '智能体应用',
    '智能体开发', 'prompt工程', '结构化输出', 'toolcalls', 'functioncalling',
    'mcp', '上下文窗口', 'token', 'rag', 'embedding', '向量', '分块', 'chunking',
    'rerank', '重排', 'top-k', 'ann', '近似最近邻', 'idf', 'tf-idf', '知识库',
    '模型选型', 'temperature', '微调', 'sft', 'lora', 'langchain', 'langgraph',
    'agent', 'llm', '大模型', 'transformer', 'deepagent', 'ai 应用开发',
  ],
  robot: [
    '机器人', '整机', '硬件', 'agv', 'amr', 'can', '485', 'ros', 'slam', '雷达', '传感器',
    'ota', '固件', 'evt', 'dvt', 'pvt', '老化', '导航', '定位', 'iot', '物联网',
  ],
  software: [
    '用例', '自动化', '性能', '压测', '接口', 'ui', 'web', 'app', '小程序', 'ci/cd',
    '缺陷', '测试流程', 'linux', 'python', '数据库',
    'okr', 'kpi', '人才梯队', '冲突处理', '沟通表达', '团队管理', '岗位匹配', '离职口径',
  ],
}

function inferExpressionRole(topic: string, module?: string): string | undefined {
  const text = `${module ?? ''} ${topic}`.toLowerCase()
  if (EXPRESSION_ROLE_HINTS.aiTest.some((term) => text.includes(term))) return 'ai_qa'
  if (EXPRESSION_ROLE_HINTS.aiApp.some((term) => text.includes(term))) return 'ai_app_dev'
  if (EXPRESSION_ROLE_HINTS.robot.some((term) => text.includes(term))) return 'robot_hardware'
  if (EXPRESSION_ROLE_HINTS.software.some((term) => text.includes(term))) return 'software_qa'
  return undefined
}

export default function App() {
  const [phase, setPhase] = useState<Phase>('input')
  const [inputMode, setInputMode] = useState<InputMode>('upload')
  const [uploadedFile, setUploadedFile] = useState<UploadedFile | null>(null)
  const [job, setJob] = useState<JobState | null>(null)
  const [transcript, setTranscript] = useState('')
  const [jd, setJd] = useState(() => window.localStorage.getItem('opc-jd') ?? '')
  const [company, setCompany] = useState(
    () => window.localStorage.getItem('opc-company') ?? '',
  )
  const [targetRole, setTargetRole] = useState(
    () => window.localStorage.getItem('opc-target-role') ?? '',
  )
  const [resume, setResume] = useState(
    () => window.localStorage.getItem('opc-resume') ?? '',
  )
  const [report, setReport] = useState<AnalysisReport | null>(null)
  const [error, setError] = useState('')
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([])
  const [knowledgeChunkCount, setKnowledgeChunkCount] = useState(0)
  const [activeResume, setActiveResume] = useState<ResumeRecord | null>(null)
  const [resumeAdvice, setResumeAdvice] = useState<ResumeAdvice | null>(null)
  const [resumeAdviceBusy, setResumeAdviceBusy] = useState(false)
  const [resumeAdviceError, setResumeAdviceError] = useState('')
  const [view, setView] = useState<WorkspaceView>('practice')
  const [quizPhase, setQuizPhase] = useState<QuizPhase>('setup')
  const [paper, setPaper] = useState<QuizPaper | null>(null)
  const [attempt, setAttempt] = useState<QuizAttempt | null>(null)
  const [mistakes, setMistakes] = useState<MistakeItem[]>([])
  const [progress, setProgress] = useState<QuizProgress | null>(null)
  const [llmConfig, setLlmConfig] = useState<LlmConfig | null>(null)
  const [reviewDashboard, setReviewDashboard] = useState<ReviewDashboard | null>(null)
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false)
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null)
  const [expressionSeed, setExpressionSeed] = useState<{
    topic: string
    roleKey?: string
    token: number
    sourceDocIds?: string[]
    sourceTag?: string
    sourceType?: string
    sourceRef?: string
  } | null>(null)
  const requestIdRef = useRef(0)
  const analysisRequestRef = useRef<{ id: number; controller: AbortController } | null>(null)
  const transcriptionRequestRef = useRef<{
    id: number
    controller: AbortController
    jobId?: string
  } | null>(null)

  useEffect(() => {
    // 页面已经完成首次渲染，移除 index.html 里的启动占位。
    document.getElementById('boot')?.remove()
  }, [])

  useEffect(() => {
    window.localStorage.setItem('opc-jd', jd)
  }, [jd])

  useEffect(() => {
    window.localStorage.setItem('opc-company', company)
  }, [company])

  useEffect(() => {
    window.localStorage.setItem('opc-target-role', targetRole)
  }, [targetRole])

  useEffect(() => {
    window.localStorage.setItem('opc-resume', resume)
  }, [resume])

  useEffect(() => {
    listKnowledgeDocuments()
      .then(setDocuments)
      .catch(() => setDocuments([]))
  }, [])

  useEffect(() => {
    getActiveResume()
      .then(setActiveResume)
      .catch(() => setActiveResume(null))
  }, [])

  useEffect(() => {
    setResumeAdvice(null)
    setResumeAdviceError('')
    if (!activeResume) return
    const resumeId = activeResume.resume_id
    const charCount = activeResume.char_count
    let cancelled = false
    loadResumeAdvice(resumeId).then((cached) => {
      if (!cancelled && cached && cached.char_count === charCount) {
        setResumeAdvice(cached)
      }
    })
    return () => {
      cancelled = true
    }
  }, [activeResume])

  useEffect(() => {
    getLlmConfig()
      .then(setLlmConfig)
      .catch(() => setLlmConfig(null))
  }, [])

  const refreshQuizState = useCallback(async () => {
    const [nextMistakes, nextProgress, nextReview] = await Promise.all([
      listMistakes().catch(() => [] as MistakeItem[]),
      getQuizProgress().catch(() => null),
      getReviewDashboard().catch(() => null),
    ])
    setMistakes(nextMistakes)
    setProgress(nextProgress)
    setReviewDashboard(nextReview)
  }, [])

  useEffect(() => {
    void refreshQuizState()
  }, [refreshQuizState])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => {
      setToast((current) => (current?.id === toast.id ? null : current))
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [toast])

  // 前端 abort 只停轮询，必须同时让后端终止推理进程，否则本地 Whisper 会一直跑。
  const stopTranscriptionJob = useCallback(() => {
    const current = transcriptionRequestRef.current
    transcriptionRequestRef.current = null
    current?.controller.abort()
    if (current?.jobId) {
      void cancelTranscriptionJob(current.jobId).catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    return () => {
      analysisRequestRef.current?.controller.abort()
      stopTranscriptionJob()
    }
  }, [stopTranscriptionJob])

  const cancelTranscription = useCallback(() => {
    stopTranscriptionJob()
    setJob(null)
    setTranscript('')
    setError('')
    setToast({
      id: Date.now(),
      message: '已取消本次转写，可重新上传或改用粘贴转写。',
    })
  }, [stopTranscriptionJob])

  const cancelAnalysis = useCallback(() => {
    analysisRequestRef.current?.controller.abort()
    analysisRequestRef.current = null
    setPhase('input')
    setError('')
    setKnowledgeChunkCount(0)
    setToast({
      id: Date.now(),
      message: '已停止等待本次 AI 分析，可修改内容后重新开始。',
    })
  }, [])

  const handlePaperReady = useCallback((next: QuizPaper) => {
    setPaper(next)
    setAttempt(null)
    setQuizPhase('running')
    setView('quiz')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const openReview = useCallback(() => {
    setView('review')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const openExpressionTopic = useCallback(
    (
      topic: string,
      module?: string,
      sourceDocIds?: string[],
      sourceTag = 'quiz_dashboard',
      reviewId?: string,
    ) => {
      setExpressionSeed({
        topic,
        roleKey: inferExpressionRole(topic, module),
        token: Date.now(),
        sourceDocIds: sourceDocIds ?? [],
        sourceTag,
        sourceType: reviewId ? 'mistake' : '',
        sourceRef: reviewId ?? '',
      })
      setView('expression')
      window.scrollTo({ top: 0, behavior: 'smooth' })
    },
    [],
  )

  const handleGraded = useCallback(
    async (next: QuizAttempt) => {
      setAttempt(next)
      setQuizPhase('result')
      await refreshQuizState()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    },
    [refreshQuizState],
  )

  const handleUploaded = useCallback(async (fileId: string, file: File) => {
    const requestId = ++requestIdRef.current
    stopTranscriptionJob()
    const controller = new AbortController()
    transcriptionRequestRef.current = { id: requestId, controller }
    const isCurrent = () => transcriptionRequestRef.current?.id === requestId

    setUploadedFile({ id: fileId, name: file.name, size: file.size })
    setJob(null)
    setTranscript('')
    setError('')
    try {
      const created = await createTranscriptionJob(fileId, controller.signal)
      if (!isCurrent()) {
        // 请求返回前用户已经取消，把后端刚建出来的任务也一起收掉。
        void cancelTranscriptionJob(created.job_id).catch(() => undefined)
        return
      }
      if (transcriptionRequestRef.current) {
        transcriptionRequestRef.current.jobId = created.job_id
      }
      setJob({
        job_id: created.job_id,
        file_id: fileId,
        status: 'queued',
        stage: '排队中',
        progress: 0,
      })
      const finished = await pollJob(
        created.job_id,
        (nextJob) => {
          if (isCurrent()) setJob(nextJob)
        },
        1500,
        controller.signal,
      )
      if (!isCurrent()) return
      setTranscript(finished.result?.text ?? '')
    } catch (transcribeError) {
      if (isAbortError(transcribeError) || !isCurrent()) return
      setError(
        transcribeError instanceof Error ? transcribeError.message : '转写失败，请重试。',
      )
    } finally {
      if (isCurrent()) transcriptionRequestRef.current = null
    }
  }, [stopTranscriptionJob])

  const isTranscribing = job?.status === 'queued' || job?.status === 'running'
  const canAnalyze = Boolean(transcript.trim()) && !isTranscribing && phase === 'input'
  const effectiveJd = targetRole.trim()
    ? `目标岗位：${targetRole.trim()}\n${jd.trim()}`.trim()
    : jd

  const handleGenerateResumeAdvice = async () => {
    if (!activeResume || resumeAdviceBusy) return
    setResumeAdviceBusy(true)
    setResumeAdviceError('')
    try {
      const result = await generateResumeAdvice({
        company,
        target_role: targetRole,
        jd,
        refresh: true,
      })
      setResumeAdvice(result)
      window.setTimeout(() => {
        document
          .getElementById('resume-advisor')
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 50)
    } catch (adviceError) {
      setResumeAdviceError(
        adviceError instanceof Error ? adviceError.message : '简历分析失败，请重试。',
      )
    } finally {
      setResumeAdviceBusy(false)
    }
  }

  const startAnalysis = async (overrideTranscript?: string) => {
    const source = (overrideTranscript ?? transcript).trim()
    if (!source) return
    const requestId = ++requestIdRef.current
    analysisRequestRef.current?.controller.abort()
    const controller = new AbortController()
    analysisRequestRef.current = { id: requestId, controller }
    const isCurrent = () => analysisRequestRef.current?.id === requestId

    setPhase('analyzing')
    setError('')
    setKnowledgeChunkCount(0)
    try {
      let knowledge = ''
      if (documents.length > 0) {
        try {
          const query = `${effectiveJd}\n${resume}\n${source.slice(0, 1800)}`.trim()
          const chunks = await searchKnowledge(
            query || source.slice(0, 1800),
            6,
            controller.signal,
          )
          if (!isCurrent()) return
          setKnowledgeChunkCount(chunks.length)
          knowledge = chunks
            .map(
              (chunk, index) =>
                `[资料 ${index + 1}] ${chunk.title}\n${chunk.text}`,
            )
            .join('\n\n')
        } catch (knowledgeError) {
          if (isAbortError(knowledgeError) || !isCurrent()) throw knowledgeError
          knowledge = ''
        }
      }
      const result = await analyze(
        {
          transcript: source,
          jd: effectiveJd,
          company,
          resume,
          knowledge,
          resume_id: activeResume?.resume_id,
        },
        controller.signal,
      )
      if (!isCurrent()) return
      setReport(result)
      setPhase('report')
    } catch (analysisError) {
      if (isAbortError(analysisError) || !isCurrent()) return
      setError(analysisError instanceof Error ? analysisError.message : 'AI 分析失败，请重试。')
      setPhase('input')
    } finally {
      if (isCurrent()) analysisRequestRef.current = null
    }
  }

  const handleInterviewFinished = useCallback(
    (interviewTranscript: string) => {
      if (!interviewTranscript.trim()) {
        setError('本场面试还没有可分析的对话内容。')
        return
      }
      setTranscript(interviewTranscript)
      void startAnalysis(interviewTranscript)
    },
    // startAnalysis 依赖的状态在同一次渲染内已是最新值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [jd, targetRole, company, resume, documents, activeResume],
  )

  const restart = () => {
    analysisRequestRef.current?.controller.abort()
    analysisRequestRef.current = null
    stopTranscriptionJob()
    setPhase('input')
    setInputMode('upload')
    setUploadedFile(null)
    setJob(null)
    setTranscript('')
    setReport(null)
    setError('')
    setToast({
      id: Date.now(),
      message: '当前练习已重置，可重新上传或开始分析。',
    })
  }

  const activeStep =
    phase === 'report' ? 3 : phase === 'analyzing' ? 2 : isTranscribing ? 1 : 0
  const jobProgress = job?.progress ? Math.round(job.progress * 100) : 0
  const jobFailed = job?.status === 'error' || job?.status === 'cancelled'
  const canResetPractice =
    view === 'practice' &&
    phase === 'input' &&
    !isTranscribing &&
    Boolean(uploadedFile || job || transcript.trim() || error)
  const canCancelPractice =
    view === 'practice' && (isTranscribing || phase === 'analyzing')

  return (
    <div className="editorial-shell min-h-screen">
      <header className="editorial-header sticky top-0 z-30">
        <div className="mx-auto flex max-w-[1440px] flex-col items-stretch gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="flex items-center gap-3">
            <span className="flex size-10 items-center justify-center rounded-xl bg-stone-900 text-amber-50 shadow-sm">
              <BrainCircuit className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h1 className="text-base font-bold tracking-tight text-stone-900">面试练习助手</h1>
              <p className="text-xs text-stone-500">录音复盘 · 逐题评分 · 知识库引用</p>
            </div>
          </div>
          <div className="flex w-full flex-wrap items-center justify-start gap-2 whitespace-nowrap sm:w-auto sm:justify-end">
            <div className="editorial-nav-group inline-flex h-10 items-stretch rounded-xl p-1 [&>button]:gap-1 [&>button]:px-2 [&>button]:text-xs [&_svg]:size-3.5 sm:[&>button]:gap-1.5 sm:[&>button]:px-3 sm:[&>button]:text-sm sm:[&_svg]:size-4">
              <button
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition ${
                  view === 'practice'
                    ? 'editorial-nav-active font-semibold'
                    : 'text-stone-500 hover:text-stone-800'
                }`}
                onClick={() => setView('practice')}
              >
                <MessagesSquare className="size-4" aria-hidden="true" />
                面试练习
              </button>
              <button
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition ${
                  view === 'quiz'
                    ? 'editorial-nav-active font-semibold'
                    : 'text-stone-500 hover:text-stone-800'
                }`}
                onClick={() => setView('quiz')}
              >
                <GraduationCap className="size-4" aria-hidden="true" />
                在线刷题
              </button>
              <button
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition ${
                  view === 'review'
                    ? 'editorial-nav-active font-semibold'
                    : 'text-stone-500 hover:text-stone-800'
                }`}
                onClick={openReview}
              >
                <BookOpenCheck className="size-4" aria-hidden="true" />
                错题复盘
              </button>
              <button
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition ${
                  view === 'expression'
                    ? 'editorial-nav-active font-semibold'
                    : 'text-stone-500 hover:text-stone-800'
                }`}
                onClick={() => {
                  setExpressionSeed(null)
                  setView('expression')
                }}
              >
                <Mic className="size-4" aria-hidden="true" />
                表达训练
              </button>
              <button
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition ${
                  view === 'knowledge'
                    ? 'editorial-nav-active font-semibold'
                    : 'text-stone-500 hover:text-stone-800'
                }`}
                onClick={() => setView('knowledge')}
              >
                <BookOpen className="size-4" aria-hidden="true" />
                知识库
                {documents.length > 0 && (
                  <span className="rounded-full bg-amber-700/12 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-amber-800 tabular-nums">
                    {documents.length}
                  </span>
                )}
              </button>
            </div>
            {canResetPractice && (
              <button type="button" className="secondary-btn h-10 px-3 text-sm font-medium" onClick={restart}>
                <RotateCcw className="size-4" aria-hidden="true" />
                重置
              </button>
            )}
            {canCancelPractice && (
              <button
                type="button"
                className="secondary-btn h-10 px-3 text-sm font-medium"
                onClick={phase === 'analyzing' ? cancelAnalysis : cancelTranscription}
              >
                <X className="size-4" aria-hidden="true" />
                {phase === 'analyzing' ? '取消分析' : '取消转写'}
              </button>
            )}
            <button
              type="button"
              className={`secondary-btn h-10 px-3 text-sm font-medium ${
                llmConfig && !llmConfig.configured
                  ? 'border-amber-300 text-amber-800 hover:border-amber-400 hover:bg-amber-50'
                  : ''
              }`}
              onClick={() => setModelSettingsOpen(true)}
            >
              <Settings className="size-4 text-stone-500" aria-hidden="true" />
              <span>
                {llmConfig?.configured
                  ? llmConfig.provider === 'deepseek'
                    ? 'DeepSeek'
                    : llmConfig.provider === 'openai'
                      ? 'OpenAI'
                      : llmConfig.provider === 'ark'
                        ? '火山引擎'
                        : 'MiniMax'
                  : '模型配置'}
              </span>
              <span
                className={`size-2 rounded-full ${
                  llmConfig?.configured ? 'bg-emerald-600' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] space-y-6 px-5 py-7">
        {view === 'practice' && (phase !== 'input' || inputMode !== 'live') && (
          <Stepper current={activeStep} />
        )}

        {view === 'practice' && error && (
          <div className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            <AlertTriangle className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">处理中断</p>
              <p className="mt-1">{error}</p>
              {job?.status === 'error' && (
                <p className="mt-1 text-xs text-red-600">
                  可以改用“粘贴转写”模式继续完成 AI 分析。
                </p>
              )}
            </div>
          </div>
        )}

        {view === 'quiz' && (
          <>
            <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
            <div className="order-1 min-w-0 space-y-5">
              <p className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-xs leading-5 text-zinc-500">
                <NotebookPen className="mt-0.5 size-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                <span>
                  考题依据知识库原文命题，客观题在本地判分；错题会自动进入错题本。
                </span>
              </p>
              {quizPhase === 'setup' && (
                <QuizSetup
                  documents={documents}
                  mistakeCount={mistakes.length}
                  progress={progress}
                  onPaperReady={handlePaperReady}
                />
              )}
              {quizPhase === 'running' && paper && (
                <QuizRunner
                  paper={paper}
                  onGraded={handleGraded}
                  onCancel={() => setQuizPhase('setup')}
                />
              )}
              {quizPhase === 'result' && attempt && (
                <QuizResult
                  attempt={attempt}
                  cumulativeMistakeCount={mistakes.length}
                  onRetryMistakes={handlePaperReady}
                  onBackToSetup={() => setQuizPhase('setup')}
                  onOpenExpression={openExpressionTopic}
                />
              )}
            </div>

            <aside className="order-2 min-w-0 space-y-5">
              <MistakeBook
                progress={progress}
                reviewDueCount={reviewDashboard?.due_count ?? 0}
                onOpenReview={openReview}
                onPaperReady={handlePaperReady}
              />
            </aside>
          </div>
          </>
        )}

        {view === 'knowledge' && (
          <div className="w-full">
            <KnowledgeLibrary documents={documents} onDocumentsChange={setDocuments} />
          </div>
        )}

        {view === 'review' && (
          <WrongReviewPage
            onPaperReady={handlePaperReady}
            onOpenExpression={openExpressionTopic}
            onBackToQuiz={() => {
              setView('quiz')
            }}
          />
        )}

        {view === 'expression' && (
          <div className="w-full">
            <ExpressionDrill
              key={expressionSeed ? `expression-${expressionSeed.token}` : 'expression-default'}
              seedTopic={expressionSeed?.topic ?? ''}
              seedRoleKey={expressionSeed?.roleKey}
              seedToken={expressionSeed?.token ?? 0}
              seedSourceDocIds={expressionSeed?.sourceDocIds ?? []}
              seedSourceTag={expressionSeed?.sourceTag ?? ''}
              seedSourceType={expressionSeed?.sourceType ?? ''}
              seedSourceRef={expressionSeed?.sourceRef ?? ''}
              documents={documents}
              activeResume={activeResume}
            />
          </div>
        )}

        {modelSettingsOpen && (
          <ModelSettings
            config={llmConfig}
            onClose={() => setModelSettingsOpen(false)}
            onSaved={setLlmConfig}
          />
        )}

        {view === 'practice' && phase === 'input' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-xl font-bold tracking-tight text-stone-900">面试练习</h2>
                <p className="text-[13px] text-stone-500">
                  已接入错题复盘 Top 3 薄弱点，模拟面试官会在追问中优先检验薄弱环节。
                </p>
              </div>
              <div className="editorial-nav-group flex flex-wrap items-center gap-0.5 rounded-xl p-1">
                <button
                  type="button"
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
                    inputMode === 'live'
                      ? 'editorial-nav-active font-semibold'
                      : 'text-stone-500 hover:text-stone-800'
                  }`}
                  onClick={() => setInputMode('live')}
                >
                  <MessagesSquare className="size-4" aria-hidden="true" />
                  模拟面试
                </button>
                <button
                  type="button"
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
                    inputMode === 'upload'
                      ? 'editorial-nav-active font-semibold'
                      : 'text-stone-500 hover:text-stone-800'
                  }`}
                  onClick={() => setInputMode('upload')}
                >
                  <AudioLines className="size-4" aria-hidden="true" />
                  录音上传
                </button>
                <button
                  type="button"
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
                    inputMode === 'paste'
                      ? 'editorial-nav-active font-semibold'
                      : 'text-stone-500 hover:text-stone-800'
                  }`}
                  onClick={() => setInputMode('paste')}
                >
                  <ClipboardPaste className="size-4" aria-hidden="true" />
                  粘贴转写
                </button>
              </div>
            </div>

            <div className="grid gap-5 xl:grid-cols-[270px_minmax(0,1fr)_320px]">
              <aside className="min-w-0 xl:sticky xl:top-24 xl:self-start">
                <TargetJobCard
                  company={company}
                  targetRole={targetRole}
                  jd={jd}
                  onCompanyChange={setCompany}
                  onTargetRoleChange={setTargetRole}
                  onJdChange={setJd}
                />
              </aside>

              <section className="tool-card min-w-0">
                <div>
                {inputMode === 'live' ? (
                  <MockInterview
                    jd={effectiveJd}
                    company={company}
                    resume={resume}
                    resumeId={activeResume?.resume_id}
                    resumeName={activeResume?.profile?.name}
                    hasKnowledge={documents.length > 0}
                    onFinished={handleInterviewFinished}
                  />
                ) : inputMode === 'upload' ? (
                  <ChunkedUploader onUploaded={handleUploaded} />
                ) : (
                  <div>
                    <label htmlFor="transcript" className="field-label">
                      转写文本
                    </label>
                    <textarea
                      id="transcript"
                      className="text-input min-h-64 font-mono text-xs leading-6"
                      value={transcript}
                      onChange={(event) => setTranscript(event.target.value)}
                      placeholder="粘贴已有转写文本。建议保留提问和回答顺序，分析会更准确。"
                    />
                  </div>
                )}
              </div>

              {inputMode === 'upload' && job && (
                <div className="mt-5 rounded-lg border border-zinc-200 bg-zinc-50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span className="font-medium text-zinc-700">
                      {job.stage ?? '处理中'}
                    </span>
                    <span className="text-zinc-500">{jobProgress}%</span>
                  </div>
                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-zinc-200">
                    <div
                      className={`h-full rounded-full ${
                        jobFailed ? 'bg-red-500' : 'bg-emerald-600'
                      }`}
                      style={{ width: `${jobFailed ? 100 : jobProgress}%` }}
                    />
                  </div>
                  {job.result && (
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-xs text-zinc-500 sm:grid-cols-4">
                      <div>
                        <dt className="font-medium text-zinc-700">时长</dt>
                        <dd>{Math.round(job.result.duration / 60)} 分钟</dd>
                      </div>
                      <div>
                        <dt className="font-medium text-zinc-700">原始大小</dt>
                        <dd>{formatBytes(job.result.original_size)}</dd>
                      </div>
                      <div>
                        <dt className="font-medium text-zinc-700">压缩后</dt>
                        <dd>{formatBytes(job.result.compressed_size)}</dd>
                      </div>
                      <div>
                        <dt className="font-medium text-zinc-700">识别分片</dt>
                        <dd>{job.result.segment_count}</dd>
                      </div>
                    </dl>
                  )}
                </div>
              )}

              {inputMode === 'upload' && transcript && (
                <div className="mt-5">
                  <label htmlFor="generated-transcript" className="field-label">
                    转写结果
                  </label>
                  <textarea
                    id="generated-transcript"
                    className="text-input min-h-40 font-mono text-xs leading-6"
                    value={transcript}
                    onChange={(event) => setTranscript(event.target.value)}
                  />
                </div>
              )}
            </section>

            <aside className="min-w-0 space-y-4">
              <ResumeManager
                key={activeResume?.resume_id ?? 'no-resume'}
                activeResume={activeResume}
                resume={resume}
                onActiveResumeChange={setActiveResume}
                onResumeChange={setResume}
              />

              <ResumeAdvisor
                key={activeResume?.resume_id ?? 'no-resume-advice'}
                activeResume={activeResume}
                advice={resumeAdvice}
                busy={resumeAdviceBusy}
                error={resumeAdviceError}
                onGenerate={() => void handleGenerateResumeAdvice()}
              />

              <div className="space-y-2">
                <button
                  type="button"
                  className="primary-btn w-full py-3 text-base"
                  onClick={() => void handleGenerateResumeAdvice()}
                  disabled={!activeResume || resumeAdviceBusy}
                >
                  {resumeAdviceBusy ? (
                    <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Play className="size-5" aria-hidden="true" />
                  )}
                  {resumeAdviceBusy ? 'AI 正在分析简历' : '生成简历优化建议'}
                </button>
                <p className="text-center text-[11px] leading-4 text-zinc-500">
                  基于简历和投递目标生成优化建议；修改目标后再次点击即可更新。
                </p>
                {canAnalyze && (
                  <button
                    type="button"
                    className="secondary-btn w-full"
                    onClick={() => void startAnalysis()}
                  >
                    <Play className="size-4" aria-hidden="true" />
                    分析面试转写
                  </button>
                )}
              </div>
              {uploadedFile && (
                <p className="text-center text-xs text-zinc-500">
                  当前文件：{uploadedFile.name}（{formatBytes(uploadedFile.size)}）
                </p>
              )}
            </aside>
          </div>
          </div>
        )}

        {view === 'practice' && phase === 'analyzing' && (
          <section className="tool-card flex flex-col items-center justify-center gap-4 py-16 text-center">
            <Loader2 className="size-10 animate-spin text-emerald-600" aria-hidden="true" />
            <div>
              <h2 className="text-lg font-semibold text-zinc-900">AI 正在复盘</h2>
              <p className="mt-2 text-sm text-zinc-500">
                正在识别问题、评估五个维度，并生成下一轮追问。
                {knowledgeChunkCount > 0
                  ? ` 已引用 ${knowledgeChunkCount} 个知识库片段。`
                  : ''}
              </p>
            </div>
          </section>
        )}

        {view === 'practice' && phase === 'report' && report && (
          <ReportView report={report} onRestart={restart} />
        )}
      </main>

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white shadow-lg"
        >
          {toast.message}
        </div>
      )}

      <footer className="editorial-footer py-5">
        <p className="mx-auto flex max-w-6xl items-center justify-center gap-2 px-4 text-center text-xs text-stone-500 2xl:max-w-[1600px]">
          <FileText className="size-4 shrink-0 text-stone-400" aria-hidden="true" />
          录音、转写和知识库保存在本地 backend/data；默认本地 Whisper 转写，分析调用你配置的 API。
        </p>
      </footer>
    </div>
  )
}
