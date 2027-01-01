import { CopyValue } from '@/components/copy-value';
import { BalanceIntegrationLab } from '@/pages/balance-integration-lab';
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { wikiTopics } from "./wiki-content";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { adminMountPath } from "@/admin-base";

export function PortalWiki(){
  const [query,setQuery]=useState(''),[search,setSearch]=useSearchParams();
  const topic=wikiTopics.find(item=>item.id===search.get('topic'))??wikiTopics[0]!;
  const normalizedQuery=query.trim().toLocaleLowerCase();
  const filtered=useMemo(()=>wikiTopics.filter(item=>[item.title,item.summary,...item.sections.flatMap(section=>[section.title,...section.text,...(section.steps??[]),section.code??''])].join(' ').toLocaleLowerCase().includes(normalizedQuery)),[normalizedQuery]);
  const visibleTopic=filtered.find(item=>item.id===topic.id)??filtered[0];
  function select(id:string){const next=new URLSearchParams(search);next.set('topic',id);setSearch(next);}
  return <section className="space-y-6" aria-label="支付功能文档"><header className="space-y-3"><h2 className="text-2xl font-semibold">StarPAY 功能 Wiki</h2><p className="text-sm leading-6 text-muted-foreground">从充值、收款、余额支付到开票 API、年服务与对账，按功能查阅操作步骤。余额支付与开票接口协议：v1。</p><div className="flex flex-wrap items-center gap-2"><Input id="wiki-search" type="search" autoComplete="off" aria-label="搜索功能文档" aria-controls="wiki-topics" placeholder="搜索：开票 API、签名、年费、退款、SDK…" value={query} onChange={event=>setQuery(event.target.value)}/>{query && <Button type="button" variant="ghost" onClick={()=>setQuery('')}>清除搜索</Button>}<span role="status" aria-live="polite" className="text-xs text-muted-foreground">{filtered.length} 个匹配章节</span></div></header>
    <div className="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]"><nav id="wiki-topics" aria-label="Wiki章节" className="space-y-1">{filtered.map(item=><Button key={item.id} type="button" className="min-h-11 w-full justify-start" variant={visibleTopic?.id===item.id?'secondary':'ghost'} onClick={()=>select(item.id)} aria-current={visibleTopic?.id===item.id?'page':undefined}>{item.title}</Button>)}{!filtered.length&&<p role="status" className="rounded-lg border p-4 text-sm text-muted-foreground">没有匹配章节。清除搜索或试试“开票”“退款”“签名”等关键词。</p>}</nav>
      {visibleTopic && <article className="min-w-0 space-y-6 rounded-lg border p-5 sm:p-7" aria-labelledby="wiki-topic-title"><div><h3 id="wiki-topic-title" className="text-xl font-semibold">{visibleTopic.title}</h3><p className="mt-2 text-sm leading-6 text-muted-foreground">{visibleTopic.summary}</p></div>{visibleTopic.sections.map(section=><section key={section.title} className="space-y-3"><h4 className="font-semibold">{section.title}</h4>{section.text.map(text=><p key={text} className="text-sm leading-7">{text}</p>)}{section.steps&&<ol className="list-decimal space-y-2 pl-5 text-sm leading-6">{section.steps.map(text=><li key={text}>{text}</li>)}</ol>}{section.code&&<CopyValue value={section.code} label={`复制${section.title}示例`}/>}</section>)}
      {['balance','sdk'].includes(visibleTopic.id)&&<a className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4" href={`${adminMountPath()}/epay/docs/balance-merchant-sdk.zip`} download>下载余额支付适配 SDK（含类型声明与说明）</a>}{visibleTopic.id==='sdk'&&<BalanceIntegrationLab/>}</article>}
    </div>
  </section>;
}
