import React, { useState, useEffect } from 'react';
import './DashboardPage.css';

interface Props {
  addLog: (msg: string, type: 'info' | 'success' | 'warning' | 'error') => void;
  session: any;
}

const MIN_INTERVAL_MINUTES = { POST: 180, SHARE: 5 } as const;

export default function AutoPostPage({ addLog, session }: Props) {
  const [isLoaded, setIsLoaded] = useState(false);
  const [mode, setMode] = useState<'SHARE' | 'POST'>('POST');
  const [groupIds, setGroupIds] = useState('');
  const [interval, setIntervalTime] = useState('180');
  const [repeatEnabled, setRepeatEnabled] = useState(true);
  const [content1, setContent1] = useState('');
  const [content2, setContent2] = useState('');
  const [content3, setContent3] = useState('');
  const [images, setImages] = useState<Array<{ path: string, preview: string }>>([]);
  const [targetUrl, setTargetUrl] = useState('');
  const [isAnonymous, setIsAnonymous] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{text: string, type: 'success' | 'error'} | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isScheduleActive, setIsScheduleActive] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [policyDraft, setPolicyDraft] = useState('');
  const [policyType, setPolicyType] = useState<'post' | 'comment' | 'ad'>('post');
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyResult, setPolicyResult] = useState<any>(null);

  useEffect(() => {
    (window as any).electronAPI?.getAutoPostConfig().then((config: any) => {
      if (config) {
        if (config.mode) setMode(config.mode);
        if (config.groupIds !== undefined) setGroupIds(config.groupIds);
        if (config.interval !== undefined) setIntervalTime(config.interval);
        if (config.repeatEnabled !== undefined) setRepeatEnabled(config.repeatEnabled);
        if (config.content1 !== undefined) setContent1(config.content1);
        if (config.content2 !== undefined) setContent2(config.content2);
        if (config.content3 !== undefined) setContent3(config.content3);
        if (config.images) setImages(config.images.filter((img: any) => img && img.path && img.path.trim().length > 0));
        if (config.targetUrl !== undefined) setTargetUrl(config.targetUrl);
        if (config.isAnonymous !== undefined) setIsAnonymous(config.isAnonymous);
      }
      setIsLoaded(true);
    }).catch((e: any) => {
      console.error('Failed to load auto post config:', e);
      setIsLoaded(true);
    });

    const syncStatus = (status: any) => {
      const active = Boolean(status?.activeLocalCampaigns?.includes('local_autopost'));
      setIsScheduleActive(active);
    };

    window.electronAPI?.getWorkerStatus?.().then(syncStatus).catch(() => {});
    window.electronAPI?.on?.('worker:status', syncStatus);

    return () => {
      window.electronAPI?.off?.('worker:status', syncStatus);
    };
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    (window as any).electronAPI?.setAutoPostConfig({
      mode, groupIds, interval, repeatEnabled, content1, content2, content3, images, targetUrl, isAnonymous
    });
  }, [isLoaded, mode, groupIds, interval, repeatEnabled, content1, content2, content3, images, targetUrl, isAnonymous]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    setStatusMsg(null);
    if (!groupIds) return alert('Vui lòng nhập danh sách nhóm!');
    const groups = groupIds.split('\n').map((g: string) => g.trim()).filter((g: string) => g);
    if (groups.length === 0) return alert('Vui lòng nhập ít nhất 1 Group ID hoặc Từ khóa');

    const minInterval = MIN_INTERVAL_MINUTES[mode];
    const intervalMinutes = parseInt(interval) || 0;
    if (repeatEnabled && intervalMinutes < minInterval) {
      return alert(`Tần suất lặp lại tối thiểu là ${minInterval} phút${mode === 'POST' ? ' (3 giờ) để tránh spam nhóm' : ''}!`);
    }

    const BLACKLIST = [
      'vay', 'tín dụng', 'bốc bát', 'bát họ', 'cầm đồ', 'cho vay',
      'tài xỉu', 'cá độ', 'nhà cái', 'đá gà', 'lô đề', 'nổ hũ', 'casino', 'bet',
      'lừa đảo', 'phản động', 'chính trị', 'đánh bạc', 'sex', '18+'
    ];

    const violatedKeywords = groups.filter(g => {
      const gLower = g.toLowerCase();
      return BLACKLIST.some(bw => gLower.includes(bw));
    });

    if (violatedKeywords.length > 0) {
      alert(`Từ khoá không hợp lệ! Vui lòng loại bỏ: ${violatedKeywords.join(', ')}`);
      return;
    }

    const metadata: any = {
      schedule: {
        repeat: repeatEnabled,
        interval: intervalMinutes,
        groupIds: groups,
        type: mode
      }
    };

    if (mode === 'POST') {
      const validImages = images.map(img => img.path).filter(p => p && p.trim().length > 0);
      const finalContent = [content1, content2, content3].filter(c => c.trim().length > 0).join(' | ');
      
      if (!finalContent.trim() && validImages.length === 0) {
        return alert('Vui lòng nhập nội dung bài đăng hoặc chọn ít nhất 1 ảnh/video hợp lệ!');
      }
      metadata.postData = { content: finalContent, imageUrls: validImages, isAnonymous };
    }

    setIsLoading(true);
    try {
      const res = await window.electronAPI?.createLocalCampaign?.({
        platform: 'FACEBOOK',
        actionType: mode === 'POST' ? 'POST_GROUP' : 'SHARE_GROUP',
        targetUrl: mode === 'POST' ? 'AUTO_POST' : targetUrl,
        targetCount: mode === 'POST' ? Math.ceil(groups.length / 3) : groups.length,
        metadata
      });

      if (res?.error) {
        addLog(`❌ Lỗi: ${res.error}`, 'error');
        setStatusMsg({ text: `Lỗi: ${res.error}`, type: 'error' });
      } else {
        setIsScheduleActive(true);
        addLog(`✅ Đã lên lịch thành công cho ${groups.length} từ khoá!`, 'success');
        setStatusMsg({
          text: repeatEnabled
            ? `Đã lên lịch thành công cho ${groups.length} từ khoá! Cứ mỗi ${interval} phút Bot sẽ chạy 1 lần.`
            : `Đã kích hoạt chạy 1 lần cho ${groups.length} từ khoá!`,
          type: 'success'
        });
        // Khởi động bot luôn để người dùng thấy nó chạy
        await window.electronAPI?.startWorker?.();
      }
    } catch (err: any) {
      addLog(`❌ Lỗi hệ thống: ${err.message}`, 'error');
      setStatusMsg({ text: `Lỗi hệ thống: ${err.message}`, type: 'error' });
    } finally {
      setIsLoading(false);
    }
  };

  const handleStopSchedule = async () => {
    if (isStopping) return;
    setIsStopping(true);
    try {
      await window.electronAPI?.stopLocalCampaign?.('local_autopost');
      setIsScheduleActive(false);
      addLog('⏹️ Đã dừng lịch trình Auto Post nhóm.', 'warning');
      setStatusMsg({ text: 'Đã dừng lịch trình Auto Post thành công.', type: 'success' });
    } catch (err: any) {
      addLog(`❌ Lỗi khi dừng lịch trình: ${err.message}`, 'error');
      setStatusMsg({ text: `Lỗi khi dừng lịch trình: ${err.message}`, type: 'error' });
    } finally {
      setIsStopping(false);
    }
  };

  const handlePolicyCheck = async () => {
    if (!policyDraft.trim()) {
      setPolicyResult({ error: 'Hãy nhập nội dung cần rà soát.' });
      return;
    }
    setPolicyLoading(true);
    setPolicyResult(null);
    try {
      const result = await window.electronAPI?.aiReviewFacebookPolicyContent?.({ content: policyDraft, contentType: policyType });
      setPolicyResult(result?.success ? result : { error: result?.error || 'Không nhận được kết quả từ AI.' });
    } catch (error: any) {
      setPolicyResult({ error: error?.message || 'Không thể kết nối AI.' });
    } finally {
      setPolicyLoading(false);
    }
  };

  const loadPostDraftForCheck = () => {
    const draft = [content1, content2, content3].map((content) => content.trim()).filter(Boolean).join('\n\n--- Nội dung biến thể ---\n\n');
    setPolicyDraft(draft);
    setPolicyType('post');
    setPolicyResult(null);
  };

  const handleJoinListedGroups = async () => {
    const groups = groupIds.split('\n').map((g) => g.trim()).filter((g) => g && g !== '[NHÓM_ĐÃ_THAM_GIA]')
    if (!groups.length) {
      setStatusMsg({ text: 'Hãy nhập URL hoặc ID nhóm cụ thể trước.', type: 'error' })
      return
    }
    setIsLoading(true)
    try {
      const result = await window.electronAPI?.createLocalCampaign?.({
        platform: 'FACEBOOK',
        actionType: 'JOIN_GROUPS',
        targetUrl: groups[0],
        targetCount: groups.length,
        metadata: { groupIds: groups, schedule: { groupIds: groups, repeat: false, interval: 0 } },
      })
      if (result?.error) throw new Error(result.error)
      await window.electronAPI?.startWorker?.()
      setStatusMsg({ text: `Đã đưa ${groups.length} nhóm vào hàng đợi tham gia. Nhóm cần duyệt/câu trả lời sẽ chờ bạn xử lý thủ công.`, type: 'success' })
      addLog(`Đã xếp hàng tham gia ${groups.length} nhóm Facebook.`, 'success')
    } catch (error: any) {
      setStatusMsg({ text: error?.message || 'Không thể xếp hàng tham gia nhóm.', type: 'error' })
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="accounts-section" style={{ maxWidth: '800px', margin: '0 auto', padding: '10px' }}>
      <div className="section-header" style={{ textAlign: 'center', marginBottom: '30px' }}>
        <h2 style={{ fontSize: '24px', background: 'linear-gradient(135deg, var(--accent-light), #a78bfa)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>
          <span style={{ WebkitTextFillColor: 'initial', filter: 'drop-shadow(0 0 10px var(--accent))' }}>🔄</span> Tự Động Đăng Bài / Lên Lịch Nhóm
        </h2>
        <p className="section-desc">Hệ thống sẽ tự động giao việc cho Bot chạy lặp lại theo chu kỳ hẹn giờ.</p>
      </div>
      
      <div style={{ 
        display: 'flex', flexDirection: 'column', gap: '20px', 
        background: 'var(--bg-card)', padding: '30px', borderRadius: 'var(--radius)', 
        border: '1px solid var(--border)', boxShadow: '0 10px 30px rgba(0,0,0,0.5)'
      }}>

        <section style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '16px', borderRadius: '10px', border: '1px solid rgba(99, 102, 241, 0.35)', background: 'rgba(99, 102, 241, 0.08)' }}>
          <div>
            <strong style={{ color: 'var(--text-primary)' }}>🛡️ AI kiểm tra vi phạm chính sách</strong>
            <div style={{ marginTop: '4px', color: 'var(--text-muted)', fontSize: '12px' }}>Rà soát văn bản theo hướng dẫn Meta và nhận cảnh báo/gợi ý chỉnh sửa trước khi sử dụng.</div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <select value={policyType} onChange={(e) => setPolicyType(e.target.value as 'post' | 'comment' | 'ad')} style={{ padding: '9px 10px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
              <option value="post">Bài viết</option>
              <option value="comment">Bình luận</option>
              <option value="ad">Nội dung quảng cáo</option>
            </select>
            <button type="button" onClick={loadPostDraftForCheck} disabled={!content1.trim() && !content2.trim() && !content3.trim()} style={{ padding: '9px 12px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-primary)', cursor: 'pointer' }}>
              Lấy nội dung bài đăng
            </button>
            <button type="button" onClick={() => { setPolicyDraft(''); setPolicyResult(null); }} style={{ padding: '9px 12px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-primary)', cursor: 'pointer' }}>
              Xóa nội dung
            </button>
          </div>
          <textarea rows={4} maxLength={12000} value={policyDraft} onChange={(e) => { setPolicyDraft(e.target.value); setPolicyResult(null); }} placeholder="Dán bài viết, bình luận hoặc nội dung quảng cáo cần kiểm tra…" style={{ width: '100%', padding: '12px 14px', background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', color: 'var(--text-primary)', fontSize: '14px', outline: 'none', resize: 'vertical' }} />
          <button type="button" onClick={() => void handlePolicyCheck()} disabled={policyLoading || !policyDraft.trim()} className="ai-btn-secondary" style={{ alignSelf: 'flex-start', opacity: policyLoading || !policyDraft.trim() ? 0.6 : 1 }}>
            {policyLoading ? 'AI đang rà soát…' : '🤖 AI kiểm tra nội dung'}
          </button>
          {policyResult?.error && <div role="alert" style={{ color: '#fca5a5', fontSize: '13px' }}>{policyResult.error}</div>}
          {policyResult?.success && (
            <div style={{ borderRadius: '8px', padding: '12px', background: 'var(--bg-primary)', border: `1px solid ${policyResult.risk === 'high' ? 'rgba(239,68,68,.6)' : policyResult.risk === 'medium' ? 'rgba(245,158,11,.6)' : 'rgba(34,211,160,.45)'}` }}>
              <strong style={{ color: policyResult.risk === 'high' ? '#fca5a5' : policyResult.risk === 'medium' ? '#fcd34d' : '#6ee7b7' }}>
                {policyResult.risk === 'high' ? 'Rủi ro cao' : policyResult.risk === 'medium' ? 'Cần xem lại' : 'Chưa thấy rủi ro rõ ràng'}
              </strong>
              <p style={{ margin: '6px 0 10px', color: 'var(--text-primary)', fontSize: '13px' }}>{policyResult.summary}</p>
              {policyResult.issues?.map((issue: any, index: number) => (
                <div key={`${issue.policyArea}-${index}`} style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border)', fontSize: '12px', color: 'var(--text-secondary)' }}>
                  <strong>{issue.policyArea} · {issue.severity === 'high' ? 'cao' : issue.severity === 'medium' ? 'vừa' : 'thấp'}</strong>
                  {issue.evidence && <div style={{ marginTop: '3px', color: 'var(--text-primary)' }}>“{issue.evidence}”</div>}
                  {issue.reason && <div style={{ marginTop: '3px' }}>{issue.reason}</div>}
                  {issue.suggestion && <div style={{ marginTop: '3px', color: '#a7f3d0' }}>Gợi ý: {issue.suggestion}</div>}
                </div>
              ))}
              <small style={{ display: 'block', marginTop: '10px', color: 'var(--text-muted)' }}>Kết quả AI chỉ mang tính tham khảo; không bảo đảm Meta sẽ duyệt. Công cụ chỉ phân tích văn bản, chưa đánh giá ảnh/video, đối tượng nhắm mục tiêu hoặc trang đích.</small>
            </div>
          )}
        </section>
        
        {/* Toggle Mode */}
        <div style={{ display: 'flex', gap: '10px', background: 'var(--bg-primary)', padding: '6px', borderRadius: 'var(--radius-sm)' }}>
          <button 
            type="button"
            onClick={() => setMode('POST')}
            style={{
              flex: 1, padding: '10px', border: 'none', borderRadius: '6px', cursor: 'pointer',
              fontWeight: 600, fontSize: '14px', transition: 'all 0.2s',
              background: mode === 'POST' ? 'var(--accent)' : 'transparent',
              color: mode === 'POST' ? '#fff' : 'var(--text-secondary)',
              boxShadow: mode === 'POST' ? '0 4px 12px var(--accent-glow)' : 'none'
            }}
          >
            📝 Đăng Bài Mới (VIP)
          </button>
          <button 
            type="button"
            onClick={() => setMode('SHARE')}
            style={{
              flex: 1, padding: '10px', border: 'none', borderRadius: '6px', cursor: 'pointer',
              fontWeight: 600, fontSize: '14px', transition: 'all 0.2s',
              background: mode === 'SHARE' ? 'var(--accent)' : 'transparent',
              color: mode === 'SHARE' ? '#fff' : 'var(--text-secondary)',
              boxShadow: mode === 'SHARE' ? '0 4px 12px var(--accent-glow)' : 'none'
            }}
          >
            🔁 Share Bài Cũ
          </button>
        </div>

        {mode === 'SHARE' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <label style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)' }}>🔗 Link Bài Viết (Cần Share):</label>
            <input 
              type="text" 
              value={targetUrl} 
              onChange={e => setTargetUrl(e.target.value)} 
              placeholder="https://facebook.com/..." 
              style={{
                width: '100%', padding: '12px 14px', background: 'var(--bg-primary)',
                border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                color: 'var(--text-primary)', fontSize: '14px', outline: 'none'
              }}
            />
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <label style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)' }}>📝 Nội dung bài viết (Spintax - Sẽ chọn ngẫu nhiên 1 trong 3 nội dung khi đăng):</label>
              
              <textarea 
                rows={3}
                value={content1} 
                onChange={e => setContent1(e.target.value)} 
                placeholder="Nhập nội dung 1..." 
                style={{
                  width: '100%', padding: '12px 14px', background: 'var(--bg-primary)',
                  border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)', fontSize: '14px', outline: 'none', resize: 'vertical'
                }}
              />
              
              <textarea 
                rows={3}
                value={content2} 
                onChange={e => setContent2(e.target.value)} 
                placeholder="Nhập nội dung 2 (tuỳ chọn)..." 
                style={{
                  width: '100%', padding: '12px 14px', background: 'var(--bg-primary)',
                  border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)', fontSize: '14px', outline: 'none', resize: 'vertical',
                  marginTop: '4px'
                }}
              />
              
              <textarea 
                rows={3}
                value={content3} 
                onChange={e => setContent3(e.target.value)} 
                placeholder="Nhập nội dung 3 (tuỳ chọn)..." 
                style={{
                  width: '100%', padding: '12px 14px', background: 'var(--bg-primary)',
                  border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)', fontSize: '14px', outline: 'none', resize: 'vertical',
                  marginTop: '4px'
                }}
              />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <label style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)' }}>🖼️ Chọn Ảnh / Video đính kèm (Có thể chọn nhiều):</label>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                <button 
                  type="button" 
                  onClick={async () => {
                    const result = await (window as any).electronAPI?.selectFiles();
                    if (result && !result.canceled && result.filePaths) {
                      const newImages = result.filePaths.map((path: string) => ({
                        path,
                        preview: `file://${path}`
                      }));
                      setImages((prev: any) => [...prev, ...newImages]);
                    }
                  }}
                  style={{
                    flex: 1, padding: '10px 14px', background: 'var(--bg-primary)',
                    border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-primary)', fontSize: '14px', outline: 'none',
                    cursor: 'pointer', textAlign: 'left'
                  }}
                >
                  📁 Bấm vào đây để chọn ảnh...
                </button>
                {images.length > 0 && (
                  <button 
                    type="button" 
                    onClick={() => setImages([])}
                    style={{ padding: '10px 15px', background: 'rgba(239, 68, 68, 0.15)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}
                  >
                    Xóa hết
                  </button>
                )}
              </div>
              
              {/* Image Preview Grid */}
              {images.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '10px' }}>
                  {images.map((img, idx) => (
                    <div key={idx} style={{ position: 'relative', width: '90px', height: '90px', borderRadius: '8px', overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--bg-secondary)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '5px' }}>
                      
                      <span style={{ fontSize: '24px', marginBottom: '5px' }}>🖼️</span>
                      <div style={{ fontSize: '10px', textAlign: 'center', wordBreak: 'break-all', color: 'var(--accent)', fontWeight: 500 }}>
                        {img.path ? img.path.split(/[/\\]/).pop() : 'Ảnh'}
                      </div>
                      
                      <button 
                        type="button"
                        onClick={() => setImages(prev => prev.filter((_, i) => i !== idx))}
                        style={{ position: 'absolute', top: '2px', right: '2px', background: 'rgba(239, 68, 68, 0.9)', color: '#fff', border: 'none', borderRadius: '50%', width: '20px', height: '20px', fontSize: '10px', cursor: 'pointer' }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)' }}>📣 Danh sách nhóm đăng theo chỉ định (URL/ID nhóm, mỗi dòng một nhóm):</label>
            <button
              type="button"
              onClick={() => setGroupIds(prev => prev ? prev + '\n[NHÓM_ĐÃ_THAM_GIA]' : '[NHÓM_ĐÃ_THAM_GIA]')}
              style={{
                background: 'rgba(255, 255, 255, 0.1)', color: 'var(--text-primary)',
                border: '1px solid var(--border)', borderRadius: '4px', padding: '4px 8px',
                fontSize: '11px', cursor: 'pointer'
              }}
            >
              ➕ Dùng nhóm đã tham gia
            </button>
          </div>
          <textarea 
            rows={5}
            value={groupIds} 
            onChange={e => setGroupIds(e.target.value)} 
            placeholder="https://www.facebook.com/groups/123456789&#10;123456789&#10;[NHÓM_ĐÃ_THAM_GIA] để dùng nhóm đã tham gia từ hệ thống" 
            style={{
              width: '100%', padding: '12px 14px', background: 'var(--bg-primary)',
              border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
              color: 'var(--text-primary)', fontSize: '14px', outline: 'none', resize: 'vertical',
              fontFamily: 'monospace'
            }}
          />
          <button type="button" className="ai-btn-secondary" disabled={isLoading} onClick={() => void handleJoinListedGroups()}>
            {isLoading ? 'Đang xếp hàng…' : '👥 Tham gia các nhóm trong danh sách'}
          </button>
          <small style={{ color: 'var(--text-muted)' }}>Chỉ gửi yêu cầu tham gia. Nhóm yêu cầu câu trả lời hoặc duyệt sẽ không được tự trả lời/thao tác tiếp.</small>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <label
            htmlFor="autopost-repeat-toggle"
            style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)', cursor: 'pointer' }}
          >
            <input
              id="autopost-repeat-toggle"
              type="checkbox"
              checked={repeatEnabled}
              onChange={e => setRepeatEnabled(e.target.checked)}
            />
            🔁 Đăng lặp lại
          </label>
          {repeatEnabled ? (
            <>
              <label style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)' }}>⏳ Tần suất lặp lại (Tính bằng Phút):</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <input
                  id="autopost-interval-input"
                  type="number"
                  value={interval}
                  onChange={e => setIntervalTime(e.target.value)}
                  required
                  style={{
                    width: '120px', padding: '12px 14px', background: 'var(--bg-primary)',
                    border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-primary)', fontSize: '16px', fontWeight: 'bold', outline: 'none'
                  }}
                />
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  {mode === 'POST'
                    ? 'Tối thiểu 180 phút (3 giờ). Ví dụ: 180 = Đăng 1 lần mỗi 3 tiếng'
                    : 'Ví dụ: 60 = Đăng 1 lần mỗi 1 tiếng'}
                </span>
              </div>
            </>
          ) : (
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Chỉ đăng 1 lần, không lặp lại.</span>
          )}

          {mode === 'POST' && (
            <label
              style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 500, color: 'var(--text-secondary)', cursor: 'pointer', marginTop: '10px' }}
            >
              <input
                type="checkbox"
                checked={isAnonymous}
                onChange={e => setIsAnonymous(e.target.checked)}
              />
              🕵️ Đăng ẩn danh (Giúp giảm tỷ lệ bị khoá nick/bắt xác minh)
            </label>
          )}
        </div>

        {statusMsg && (
          <div style={{
            padding: '12px 16px', borderRadius: 'var(--radius-sm)',
            background: statusMsg.type === 'success' ? 'rgba(34, 211, 160, 0.15)' : 'rgba(239, 68, 68, 0.15)',
            border: `1px solid ${statusMsg.type === 'success' ? 'rgba(34, 211, 160, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
            color: statusMsg.type === 'success' ? 'var(--success)' : '#fca5a5',
            fontWeight: 500, fontSize: '14px', display: 'flex', alignItems: 'center', gap: '8px',
            marginTop: '10px'
          }}>
            <span>{statusMsg.type === 'success' ? '✅' : '❌'}</span>
            {statusMsg.text}
          </div>
        )}

        {isScheduleActive && (
          <div style={{
            padding: '10px 14px',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(34, 211, 160, 0.1)',
            border: '1px solid rgba(34, 211, 160, 0.3)',
            color: 'var(--success)',
            fontSize: '13px',
            fontWeight: 500,
            display: 'flex',
            alignItems: 'center',
            gap: '8px'
          }}>
            <span>🟢</span>
            <span>Lịch trình Auto Post đang hoạt động. Bấm &quot;Dừng Lịch Trình&quot; bất cứ lúc nào để huỷ ngay.</span>
          </div>
        )}

        <div style={{ display: 'flex', gap: '12px', marginTop: '10px', flexWrap: 'wrap' }}>
          <button 
            type="button" 
            onClick={handleSubmit}
            disabled={isLoading || isStopping}
            style={{
              flex: 2, minWidth: '220px', padding: '14px', background: 'linear-gradient(135deg, var(--accent), #a78bfa)',
              border: 'none', borderRadius: 'var(--radius-sm)', color: '#fff', fontSize: '15px', fontWeight: 600,
              cursor: (isLoading || isStopping) ? 'not-allowed' : 'pointer', opacity: (isLoading || isStopping) ? 0.7 : 1, boxShadow: '0 4px 20px var(--accent-glow)', transition: 'all 0.2s', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px'
            }}
            onMouseOver={(e) => !(isLoading || isStopping) && (e.currentTarget.style.transform = 'translateY(-2px)')}
            onMouseOut={(e) => !(isLoading || isStopping) && (e.currentTarget.style.transform = 'translateY(0)')}
          >
            {isLoading ? '⏳ Đang xử lý...' : (isScheduleActive ? '🔄 Chạy Lại Lịch Trình' : '🚀 Kích Hoạt Lịch Trình (Miễn Phí)')}
          </button>

          <button
            type="button"
            onClick={handleStopSchedule}
            disabled={!isScheduleActive || isStopping}
            style={{
              flex: 1, minWidth: '170px', padding: '14px',
              background: isScheduleActive ? 'linear-gradient(135deg, #ef4444, #dc2626)' : 'rgba(239, 68, 68, 0.12)',
              border: isScheduleActive ? 'none' : '1px solid rgba(239, 68, 68, 0.35)',
              borderRadius: 'var(--radius-sm)',
              color: isScheduleActive ? '#fff' : '#f87171',
              fontSize: '15px', fontWeight: 600,
              cursor: (!isScheduleActive || isStopping) ? 'not-allowed' : 'pointer',
              opacity: (!isScheduleActive || isStopping) ? 0.5 : 1,
              boxShadow: isScheduleActive ? '0 4px 16px rgba(239, 68, 68, 0.35)' : 'none',
              transition: 'all 0.2s',
              display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px'
            }}
            onMouseOver={(e) => isScheduleActive && !isStopping && (e.currentTarget.style.transform = 'translateY(-2px)')}
            onMouseOut={(e) => isScheduleActive && !isStopping && (e.currentTarget.style.transform = 'translateY(0)')}
          >
            {isStopping ? '⏳ Đang dừng...' : '⏹️ Dừng Lịch Trình'}
          </button>
        </div>
      </div>
    </div>
  );
}
