import { Ellipsis, Plus } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { getAuthGeneration } from "../lib/authToken";
import { useWords } from "../store/words";

export function WordBagTopics({ topics, counts, removableTopics, selected, total, onSelect, onManage }: {
  topics: string[];
  counts: ReadonlyMap<string, number>;
  removableTopics: ReadonlySet<string>;
  selected: string;
  total: number;
  onSelect: (topic: string) => void;
  onManage: (topic: string) => void;
}) {
  const loadFailed = useWords(s => s.topicsError);
  const createTopic = useWords(s => s.createTopic);
  const refreshTopics = useWords(s => s.refreshTopics);
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [existingTopic, setExistingTopic] = useState<string>();
  const nameField = useRef<HTMLInputElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const creating = draft !== null;

  useEffect(() => {
    if (creating) nameField.current?.focus();
  }, [creating]);

  function close() {
    setDraft(null);
    setError("");
    setExistingTopic(undefined);
    createButton.current?.focus();
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    const name = draft?.trim();
    if (!name || pending) return;
    if (name === "全部收藏") {
      setError("请使用另一个名称。");
      return;
    }
    if (topics.includes(name)) {
      setError("已有同名话题。");
      setExistingTopic(name);
      return;
    }
    const generation = getAuthGeneration();
    setPending(true);
    setError("");
    try {
      const saved = await createTopic(name);
      if (generation === getAuthGeneration()) {
        close();
        onSelect(saved);
      }
    } catch {
      if (generation === getAuthGeneration()) setError("话题未创建，请重试。");
    } finally {
      if (generation === getAuthGeneration()) setPending(false);
    }
  }

  return <nav className="wordbag-topics" aria-label="话题目录">
    <div className="wordbag-topics-heading">
      <h2>话题</h2>
      <button ref={createButton} type="button" className="ui-link" aria-expanded={creating}
        disabled={pending} onClick={() => creating ? close() : setDraft("")}>
        <Plus size={16} aria-hidden="true" /> 新建话题
      </button>
    </div>
    {creating && <form className="wordbag-new-topic" onSubmit={create} onKeyDown={event => {
      if (event.key === "Escape" && !pending) close();
    }}>
      <input ref={nameField} aria-label="新话题名称" placeholder="话题名称" value={draft} maxLength={48} disabled={pending}
        onChange={event => { setDraft(event.target.value); setError(""); setExistingTopic(undefined); }} />
      {error && <p role="alert">{error}</p>}
      {existingTopic && <button type="button" className="ui-link" onClick={() => { onSelect(existingTopic); close(); }}>
        打开已有话题
      </button>}
      <div className="wordbag-new-topic-actions">
        <button type="button" className="ui-link" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="ui-button" disabled={pending || !draft.trim()}>
          {pending ? "创建中…" : "创建"}
        </button>
      </div>
    </form>}
    {loadFailed && <button type="button" className="ui-link wordbag-topics-retry" onClick={() => void refreshTopics()}>
      重试读取自定义话题
    </button>}
    <ul>
      {["", ...topics].map(topic => <li key={topic} data-selected={selected === topic || undefined}>
        <button type="button" className="wordbag-topic-choice" aria-pressed={selected === topic}
          aria-label={`${topic || "全部收藏"}，${topic ? counts.get(topic) ?? 0 : total} 条收藏`}
          onClick={() => onSelect(topic)}>
          <span>{topic || "全部收藏"}</span>
          <small>{topic ? counts.get(topic) ?? 0 : total}</small>
        </button>
        {removableTopics.has(topic) && <button type="button" className="wordbag-topic-manage"
          aria-label={`管理话题 ${topic}`} onClick={() => onManage(topic)}><Ellipsis size={18} aria-hidden="true" /></button>}
      </li>)}
    </ul>
  </nav>;
}
