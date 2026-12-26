import { Activity, ArrowRight, Clock3, Mic } from "lucide-react";
import type { AdminExperience, TelemetryWriter, VoiceRounds } from "../lib/adminApi";
import { ms, number, date } from "../lib/adminFormatting";

export function VoiceRoundSummary({ rounds, inspect }: {
  rounds: VoiceRounds; inspect: (trace: string, trigger: HTMLElement) => void;
}) {
  const failure = rounds.latest_failure_id;
  const parts = [
    { label: "直接完成", value: rounds.completed - rounds.recovered, tone: "complete" },
    { label: "恢复成功", value: rounds.recovered, tone: "recovered" },
    { label: "最终失败", value: rounds.failed, tone: "failed" },
    { label: "取消", value: rounds.cancelled, tone: "cancelled" },
    { label: "缺少结果", value: rounds.incomplete, tone: "incomplete" },
  ];
  return <section className="admin-panel admin-rounds" aria-label="语音轮次">
    <div className="admin-panel-heading">
      <h2><Mic size={16} aria-hidden="true" />语音轮次 <span>浏览器 · 按交互编号去重</span></h2>
      {failure && <button className="admin-inline-link" onClick={event => inspect(failure, event.currentTarget)}>
        查看最近失败 <ArrowRight size={14} aria-hidden="true" />
      </button>}
    </div>
    {rounds.total > 0 ? <div className="admin-round-breakdown">
      <div className="admin-round-total"><strong>{number(rounds.total)}</strong> 轮</div>
      <div>
        <div className="admin-round-bar" aria-hidden="true">{parts.map(p =>
          p.value > 0 && <i key={p.tone} data-tone={p.tone} style={{ flex: p.value }} />)}</div>
        <dl>{parts.map(p => <div key={p.tone}>
          <dt><i data-tone={p.tone} />{p.label}</dt><dd>{number(p.value)}</dd>
        </div>)}</dl>
      </div>
    </div> : <p className="admin-panel-caption">暂无可按轮次统计的语音记录。</p>}
    <p className="admin-panel-caption">共 {number(rounds.failure_samples)} 条异常样本，同一轮可能上报多次。
      有 {number(rounds.unlinked_samples)} 条样本缺少交互编号，未计入轮次，其中 {number(rounds.unlinked_failures)} 条异常已包含在样本总数中。</p>
  </section>;
}

export function CollectorSummary({ writer }: { writer: TelemetryWriter }) {
  return <section className="admin-panel admin-summary-panel admin-collector" aria-label="采集性能">
    <div className="admin-panel-heading">
      <h2><Activity size={16} aria-hidden="true" />采集性能</h2>
      <span>当前服务进程 · 自 {date(writer.started_at)}（北京时间）起，覆盖所有流量</span>
    </div>
    <dl>
      <div><dt>排队 P95</dt><dd>{ms(writer.queue_wait_ms.p95)}</dd></div>
      <div><dt>批量写入 P95</dt><dd>{ms(writer.batch_write_ms.p95)}</dd></div>
      <div><dt>未保留样本</dt><dd>{number(writer.discarded_since_restart)} 条</dd></div>
      <div><dt>队列已满</dt><dd>{number(writer.queue_full_since_restart)} 条</dd></div>
    </dl>
    <p className="admin-panel-caption">共尝试写入 {number(writer.batches_since_restart)} 批，耗时各取最近 256 个样本。
      未保留样本指本次提交因容量、过期或编号冲突被舍弃的监控数据，不含历史清理。学习记录独立保存。</p>
  </section>;
}

const stageNames: Record<string, string> = {
  "model.first_text": "模型请求至首段文本",
  "chat.first_text": "浏览器请求至首段文本",
  "chat.complete": "浏览器请求至全文返回",
  "speech.request_to_audio": "提交至播放开始回调",
};

export function ExperienceOverview({ experience, onPlaybackDetails }: { experience: AdminExperience; onPlaybackDetails: () => void }) {
  const { stages, playback } = experience;
  const samples = playback.completed + playback.failed + playback.cancelled;
  const recoveryResults = playback.recovered + playback.recovery_failed + playback.recovery_cancelled;
  return <div className="admin-experience-grid">
    <section className="admin-panel" aria-label="新对话等待">
      <div className="admin-panel-heading"><h2><Clock3 size={16} />新对话等待</h2><span>流式场景对话</span></div>
      <div className="admin-table-wrap"><table><thead><tr><th scope="col">计时区间</th><th scope="col">P50</th><th scope="col">P95</th><th scope="col">样本</th></tr></thead>
        <tbody>{stages.map(stage => <tr key={stage.operation}>
          <td>{stageNames[stage.operation] ?? stage.operation}</td><td>{ms(stage.p50)}</td><td>{ms(stage.p95)}</td><td>{number(stage.samples)}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="admin-panel-caption">各行按成功采集的样本分别计算，起点和覆盖范围不同。播放开始取浏览器回调，各段分位数不累加。</p>
    </section>
    <section className="admin-panel" aria-label="语音播放结果">
      <div className="admin-panel-heading"><h2>语音播放结果</h2><button className="admin-inline-link" onClick={onPlaybackDetails}>查看记录 <ArrowRight size={14} /></button></div>
      <dl className="admin-voice-summary">
        <div><dt>播放完成</dt><dd>{samples ? number(playback.completed) : "—"}</dd></div>
        <div><dt>播放失败</dt><dd>{samples ? number(playback.failed) : "—"}</dd></div>
        <div><dt>回退后完成</dt><dd>{recoveryResults ? number(playback.recovered) : "—"}</dd></div>
        <div><dt>回退后失败</dt><dd>{recoveryResults ? number(playback.recovery_failed) : "—"}</dd></div>
      </dl>
      <p className="admin-panel-caption">{samples
        ? `${number(samples)} 条播放结果，取消 ${number(playback.cancelled)} 条。${playback.classified ? `有启动状态的 ${number(playback.classified)} 条中，${number(playback.never_started)} 条失败且未启动。` : "尚无新版启动状态样本。"}`
        : "暂无播放结果样本。"}{recoveryResults > 0 && `回退后取消 ${number(playback.recovery_cancelled)} 条。`} 回退属于播放结果的子集。</p>
    </section>
  </div>;
}
