import { useId } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { centsText } from "@/api/merchant-console";

type TrendDay = { date: string; amountCents: number; confirmed: number; created: number };
type TrendMetric = "amountCents" | "created";

export default function PortalTrendChart({ days, metric, trend }: { days: number; metric: TrendMetric; trend: TrendDay[] }) {
  const gradientId = "portal-income-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return <div className="portal-chart" aria-label={`${days}天${metric === "amountCents" ? "收款金额" : "新建订单"}趋势，精确数值可切换每日数据`}><ResponsiveContainer width="100%" height="100%"><AreaChart data={trend} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}><defs><linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--foreground)" stopOpacity={0.18} /><stop offset="100%" stopColor="var(--foreground)" stopOpacity={0.01} /></linearGradient></defs><CartesianGrid vertical={false} stroke="var(--border)" /><XAxis dataKey="date" tickFormatter={date => String(date).slice(5).replace("-", "/")} axisLine={false} tickLine={false} minTickGap={40} tick={{ fontSize: 12, fill: "var(--muted-foreground)" }} /><YAxis width={64} tickFormatter={value => metric === "amountCents" ? `¥${Number(value) / 100}` : String(value)} axisLine={false} tickLine={false} allowDecimals={false} tick={{ fontSize: 12, fill: "var(--muted-foreground)" }} /><Tooltip contentStyle={{ background: "var(--popover)", color: "var(--popover-foreground)", border: "1px solid var(--border)", borderRadius: 8 }} formatter={value => [metric === "amountCents" ? `¥${centsText(Number(value))}` : String(value), metric === "amountCents" ? "收款金额" : "新建订单"]} /><Area isAnimationActive={false} type="monotone" dataKey={metric} stroke="var(--foreground)" strokeWidth={2} fill={`url(#${gradientId})`} /></AreaChart></ResponsiveContainer></div>;
}
