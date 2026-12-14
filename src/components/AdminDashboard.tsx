import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, RefreshCw, ShieldAlert, ShieldCheck, Users } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useChatStore } from '../store/useChatStore';

interface AdminMetrics {
  totalUsers: number;
  dailyActiveUsers: number;
  monthlyActiveUsers: number;
  messageVolume: number;
  activeConversations: number;
  groupCount: number;
  callCount: number;
  openReports: number;
  storageBytes: number;
  activeWsConnections: number;
  uptimeSeconds: number;
  memoryMb: number;
}

interface AdminUserRow {
  id: string;
  username: string;
  email: string | null;
  phone: string | null;
  displayName: string;
  role: string;
  isSuspended: boolean;
  isOnline: boolean;
  createdAt: string;
}

interface AdminReportRow {
  id: string;
  reporterUsername: string;
  targetUsername: string | null;
  targetUserId: string | null;
  category: string;
  details: string;
  status: string;
  resolutionNote: string | null;
  createdAt: string;
}

interface AuditLogRow {
  id: string;
  actorUsername: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: string;
}

export const AdminDashboard: React.FC = () => {
  const { user, pushToast } = useChatStore();
  const [tab, setTab] = useState<'reports' | 'users' | 'audit'>('reports');
  const [metrics, setMetrics] = useState<AdminMetrics | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [reports, setReports] = useState<AdminReportRow[]>([]);
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [loading, setLoading] = useState(true);

  const loadAdmin = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, uRes, rRes, aRes] = await Promise.all([
        apiFetch<{ metrics: AdminMetrics }>('/api/v1/admin/overview'),
        apiFetch<{ users: AdminUserRow[] }>('/api/v1/admin/users'),
        apiFetch<{ reports: AdminReportRow[] }>('/api/v1/admin/reports'),
        apiFetch<{ logs: AuditLogRow[] }>('/api/v1/admin/audit-logs'),
      ]);
      setMetrics(mRes.metrics);
      setUsers(uRes.users);
      setReports(rRes.reports);
      setLogs(aRes.logs);
    } catch (err) {
      pushToast({
        title: 'Admin access error',
        body: err instanceof Error ? err.message : 'Unable to load admin metrics',
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void loadAdmin();
  }, [loadAdmin]);

  if (user?.role !== 'admin' && user?.role !== 'moderator') {
    return (
      <div className="flex flex-1 items-center justify-center bg-white dark:bg-[#101010] p-8 text-center">
        <div className="max-w-sm space-y-2">
          <ShieldAlert className="h-8 w-8 text-red-500 mx-auto" />
          <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
            Admin Authorization Required
          </h2>
          <p className="text-xs text-neutral-500">Your account does not hold moderator or administrator permissions.</p>
        </div>
      </div>
    );
  }

  const toggleSuspend = async (target: AdminUserRow) => {
    try {
      await apiFetch(`/api/v1/admin/users/${target.id}/${target.isSuspended ? 'restore' : 'suspend'}`, {
        method: 'POST',
      });
      await loadAdmin();
    } catch (err) {
      pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const updateReportStatus = async (reportId: string, status: string) => {
    try {
      await apiFetch(`/api/v1/admin/reports/${reportId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      await loadAdmin();
    } catch (err) {
      pushToast({ title: 'Update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  return (
    <div className="flex flex-1 flex-col bg-white dark:bg-[#101010] overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl px-5 py-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 dark:border-neutral-800 pb-4">
          <div>
            <h1 className="font-display text-xl font-semibold text-neutral-900 dark:text-neutral-100">
              Platform Administration
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
              Aggregate operational metrics, moderation reports, and audit logs (private message contents are never exposed)
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAdmin()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
        </div>

        {/* Metrics Grid */}
        {metrics && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Total Users', value: metrics.totalUsers },
              { label: 'DAU (24h)', value: metrics.dailyActiveUsers },
              { label: 'MAU (30d)', value: metrics.monthlyActiveUsers },
              { label: 'Messages', value: metrics.messageVolume },
              { label: 'Conversations', value: metrics.activeConversations },
              { label: 'Open Reports', value: metrics.openReports },
              { label: 'Groups', value: metrics.groupCount },
              { label: 'Calls', value: metrics.callCount },
              { label: 'Live WS', value: metrics.activeWsConnections },
              { label: 'Storage (MB)', value: (metrics.storageBytes / (1024 * 1024)).toFixed(2) },
              { label: 'Uptime (s)', value: metrics.uptimeSeconds },
              { label: 'Memory (MB)', value: metrics.memoryMb },
            ].map((kpi) => (
              <div
                key={kpi.label}
                className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#181818] p-3.5"
              >
                <p className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">{kpi.label}</p>
                <p className="mt-1 font-mono text-lg font-semibold text-neutral-900 dark:text-neutral-100 tabular-nums">
                  {kpi.value}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Section Tabs */}
        <div className="inline-flex rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-1">
          <button
            type="button"
            onClick={() => setTab('reports')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium ${
              tab === 'reports'
                ? 'bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 shadow-xs'
                : 'text-neutral-500'
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>Reports ({reports.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('users')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium ${
              tab === 'users'
                ? 'bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 shadow-xs'
                : 'text-neutral-500'
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            <span>Users ({users.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium ${
              tab === 'audit'
                ? 'bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 shadow-xs'
                : 'text-neutral-500'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>Audit Logs</span>
          </button>
        </div>

        {loading ? (
          <p className="text-sm text-neutral-500 py-6">Loading administrative data...</p>
        ) : tab === 'reports' ? (
          <div className="space-y-2.5">
            {reports.length === 0 ? (
              <p className="text-sm text-neutral-500 py-8">No moderation reports submitted.</p>
            ) : (
              reports.map((r) => (
                <div
                  key={r.id}
                  className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-4 flex flex-wrap items-center justify-between gap-4"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-neutral-900 dark:text-neutral-100">{r.category}</span>
                      <span className="text-neutral-400">·</span>
                      <span className="text-neutral-500">
                        Reporter: @{r.reporterUsername} {r.targetUsername ? `→ Target: @${r.targetUsername}` : ''}
                      </span>
                    </div>
                    {r.details && <p className="text-xs text-neutral-600 dark:text-neutral-300">{r.details}</p>}
                  </div>
                  <select
                    value={r.status}
                    onChange={(e) => void updateReportStatus(r.id, e.target.value)}
                    className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#101010] px-2.5 py-1.5 text-xs"
                  >
                    <option value="open">Open</option>
                    <option value="reviewing">Reviewing</option>
                    <option value="resolved">Resolved</option>
                    <option value="dismissed">Dismissed</option>
                  </select>
                </div>
              ))
            )}
          </div>
        ) : tab === 'users' ? (
          <div className="overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 dark:bg-[#181818] text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                <tr>
                  <th className="px-4 py-3 font-medium">User</th>
                  <th className="px-4 py-3 font-medium">Role</th>
                  <th className="px-4 py-3 font-medium">State</th>
                  <th className="px-4 py-3 font-medium">Joined</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-neutral-50/70 dark:hover:bg-[#181818]/60">
                    <td className="px-4 py-3">
                      <p className="font-medium text-neutral-900 dark:text-neutral-100">{u.displayName}</p>
                      <p className="font-mono text-[11px] text-neutral-500">@{u.username}</p>
                    </td>
                    <td className="px-4 py-3 capitalize">{u.role}</td>
                    <td className="px-4 py-3">
                      {u.isSuspended ? (
                        <span className="text-red-500 font-medium">Suspended</span>
                      ) : u.isOnline ? (
                        <span className="text-emerald-500 font-medium">Online</span>
                      ) : (
                        <span className="text-neutral-500">Active</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-neutral-500">
                      {new Date(u.createdAt).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {u.id !== user.id && (
                        <button
                          type="button"
                          onClick={() => void toggleSuspend(u)}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                            u.isSuspended
                              ? 'border-emerald-300 text-emerald-600 dark:border-emerald-800 dark:text-emerald-400'
                              : 'border-red-300 text-red-600 dark:border-red-800 dark:text-red-400'
                          }`}
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          <span>{u.isSuspended ? 'Restore' : 'Suspend'}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 dark:bg-[#181818] text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                <tr>
                  <th className="px-4 py-3 font-medium">Time</th>
                  <th className="px-4 py-3 font-medium">Actor</th>
                  <th className="px-4 py-3 font-medium">Action</th>
                  <th className="px-4 py-3 font-medium">Target</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-neutral-500">
                      {new Date(l.createdAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5 font-mono">@{l.actorUsername}</td>
                    <td className="px-4 py-2.5 font-mono text-[#FF6B35]">{l.action}</td>
                    <td className="px-4 py-2.5 text-neutral-500">
                      {l.targetType} {l.targetId ? `(${l.targetId.slice(0, 8)})` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
