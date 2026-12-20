import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { getScenario } from "../data/scenarios";
import { postFeedback, type CustomScene } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import {
  clearConversationDraft, conversationScope, pendingConversationSave, readConversationDraft,
  saveConversationDraft, trackConversationSave, type ConversationDraft, type ConversationScope,
} from "../lib/conversationDraft";
import { includeMarkedCorrections } from "../lib/practiceCorrections";
import { continueEditable } from "../lib/practiceDraft";
import { forgetReport } from "../lib/reportDraft";
import { checkpointGuestSession, persistSessionOnce, unscoredSession } from "../lib/sessionSave";
import { useSession } from "../store/session";
import { Buddy } from "./Buddy";

/** Keep the opener, microphone and previous transcript inactive until the
 * learner decides what to do with an interrupted session. */
export function ConversationResume({ id, custom, children }: {
  id: string;
  custom: CustomScene | null;
  children: (scope: ConversationScope, restored: ConversationDraft | null) => ReactNode;
}) {
  const [generation] = useState(getAuthGeneration);
  const navigate = useNavigate();
  const [scope] = useState(() => conversationScope(id, custom));
  const [draft, setDraft] = useState(() => readConversationDraft(scope));
  const [restored, setRestored] = useState<ConversationDraft | null>(null);
  const [saving, setSaving] = useState(() => draft ? pendingConversationSave(draft.practiceId) : undefined);
  useEffect(() => {
    if (!saving) return;
    let active = true;
    void saving.then(() => {
      if (!active || generation !== getAuthGeneration()) return;
      setDraft(readConversationDraft(scope));
      setSaving(undefined);
    });
    return () => { active = false; };
  }, [saving, scope, generation]);

  if (!draft) return children(scope, restored);

  function choose(discard: boolean) {
    if (!draft || saving || generation !== getAuthGeneration()) return;
    const pending = pendingConversationSave(draft.practiceId);
    if (pending) {
      setSaving(pending);
      return;
    }
    const current = readConversationDraft(scope, draft.practiceId);
    if (!current || current.submitted !== draft.submitted) {
      setDraft(readConversationDraft(scope));
      return;
    }
    if (discard) {
      clearConversationDraft(scope, current.practiceId);
      if (current.submitted === "report") {
        const session = useSession.getState();
        if (session.practiceId === current.practiceId) session.clear();
        forgetReport(current.practiceId);
      }
      setDraft(readConversationDraft(scope));
      return;
    }
    if (current.submitted === "report") {
      navigate(`/report/${current.practiceId}`);
      return;
    } else if (current.submitted) {
      if (!checkpointGuestSession(id, current.messages, current.marked, current.practiceId, generation, custom)) return;
      const previous = postFeedback(id, current.messages, undefined, custom ?? undefined)
        .then(result => includeMarkedCorrections(result, current.marked), () => unscoredSession(current.marked))
        .then(feedback => persistSessionOnce(id, current.messages, feedback, current.practiceId, generation, custom));
      setSaving(trackConversationSave(scope, current, generation, previous));
      return;
    }
    const resumed = continueEditable(current);
    if (resumed !== current && saveConversationDraft(scope, resumed) &&
        !readConversationDraft(scope, current.practiceId)?.submitted) {
      clearConversationDraft(scope, current.practiceId);
    }
    setRestored(resumed);
    setDraft(null);
  }

  const turns = draft.messages.filter(message => message.role === "user").length;
  return (
    <main id="spoken-main" tabIndex={-1} className="mx-auto max-w-xl px-5 py-12">
      <Link className="text-sm font-semibold text-muted" to="/scenes">返回场景</Link>
      <section className="mt-5 rounded-2xl border border-border bg-surface p-6 shadow-soft">
        <div className="flex items-center gap-4">
          <Buddy mood="listening" size={66} />
          <div>
            <p className="eyebrow">{custom?.title_zh ?? getScenario(id)?.titleZh}</p>
            <h1 className="mt-2 text-xl font-bold">
              {saving ? "正在保存上次练习…" : draft.submitted ? "上次练习尚未确认完成" : turns ? "继续上次的对话？" : "还有一句没发出"}
            </h1>
          </div>
        </div>
        {!saving && <>
          <p className="my-5 text-sm leading-relaxed text-muted">
            {turns ? `你已回答 ${turns} 次。` : ""}
            {draft.submitted === "report" ? "可以继续生成小结并保存练习。"
              : draft.submitted ? "重试保存后就能开始新的对话。" : "此浏览器保留了文字内容。继续练习不会自动开启麦克风。"}
            {draft.submitted && "放弃只会清除本机草稿，已保存的记录会保留。"}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="ui-button" onClick={() => choose(false)}>
              {draft.submitted === "report" ? "继续查看小结" : draft.submitted ? "重试保存" : "继续练习"} <ArrowRight size={15} />
            </button>
            <button type="button" className="ui-secondary" onClick={() => choose(true)}>放弃本次</button>
          </div>
        </>}
      </section>
    </main>
  );
}
