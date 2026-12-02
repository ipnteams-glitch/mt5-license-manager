// ── Supabase Queries — replaces sheets.ts ──
import { supabase } from "./supabase-client";
import { v4 as uuidv4 } from "uuid";
import type { Member, Port, Payment, PackageType, PortfolioAccount, PortSystem, Agent, AgentWithdrawal } from "@/types";
import { PACKAGES, PORT_ADDON_PORTS } from "@/types";

// ═══════════ Members ═══════════

export async function getAllMembers(): Promise<Member[]> {
  const { data } = await supabase.from("members").select("*").order("created_at");
  return (data || []) as Member[];
}
export async function getMemberByEmail(email: string): Promise<Member | null> {
  const { data } = await supabase.from("members").select("*").eq("email", email).single();
  return data as Member | null;
}

// ponytail: cascade delete all data for an email
export async function deleteMemberCascade(email: string): Promise<{ deleted: string[] }> {
  const tables = ["ports", "payments", "portfolio_accounts", "crypto_wallets", "crypto_topups", "port_systems"];
  const deleted: string[] = [];
  for (const t of tables) {
    const col = (t === "ports" || t === "portfolio_accounts") ? "member_email" : "email";
    try { await supabase.from(t).delete().eq(col, email); deleted.push(t); } catch {}
  }
  try { await supabase.from("members").delete().eq("email", email); deleted.push("members"); } catch {}
  return { deleted };
}

export async function upsertMember(email: string, name: string): Promise<void> {
  const existing = await getMemberByEmail(email);
  if (existing) return;
  const exp = new Date(); exp.setDate(exp.getDate() + 14); await supabase.from("members").insert({ email, name, role: "user", package: "freenew", max_ports: 5, expiry_date: exp.toISOString() });
}
export async function updateMemberPackage(email: string, pkg: PackageType, maxPorts: number, expiryDate: string): Promise<void> {
  const patch: Record<string, unknown> = { package: pkg, max_ports: maxPorts, expiry_date: expiryDate || null };
  // Earning the legacy free promo sets a permanent 1-port entitlement that
  // survives a later upgrade. Only ever set it true here, never clear it.
  if (pkg === "free") patch.legacy_free_port = true;
  await supabase.from("members").update(patch).eq("email", email);
}
export async function setAddonIbVpsExpiry(email: string, expiry?: string): Promise<string> {
  const exp = expiry || (() => { const d = new Date(); d.setFullYear(d.getFullYear() + 1); return d.toISOString(); })();
  await supabase.from("members").update({ addon_ib_vps_expiry: exp }).eq("email", email);
  return exp;
}
export async function setIbVpsChoice(email: string, choice: string): Promise<void> {
  await supabase.from("members").update({ ib_vps_choice: choice }).eq("email", email);
}
// ponytail: check if member has ever bought a paid non-VPS package
export async function hasBoughtPaidPackage(email: string): Promise<boolean> {
  const { data } = await supabase.from("payments").select("package").eq("email", email).eq("status", "paid");
  if (!data || data.length === 0) return false;
  return data.some((p: any) => p.package !== "ib_vps_2200");
}

export function canUpgrade(currentPkg: PackageType, newPkg: PackageType, isExpired: boolean) {
  if (currentPkg === "free_ib" || currentPkg === "live_with_us" || currentPkg === "ib_folio") return { allowed: false, reason: "Already on lifetime plan" };
  if (newPkg === "ib_vps_2200") {
    if (!["live_with_us", "free_ib"].includes(currentPkg) && !isExpired && !["4900_1y"].includes(currentPkg))
      return { allowed: false, reason: "VIP only" };
    return { allowed: true };
  }
  const cr = PACKAGES[currentPkg]?.rank || 0, nr = PACKAGES[newPkg]?.rank || 0;
  if (isExpired) return { allowed: true };
  if (nr < cr) return { allowed: false, reason: "Cannot downgrade" };
  return { allowed: true };
}
export function calculateNewExpiry(member: Member, pkg: PackageType) {
  const info = PACKAGES[pkg], now = new Date();
  const expired = member.expiry_date ? new Date(member.expiry_date) <= now : false;
  if (expired || !member.expiry_date) now.setDate(now.getDate() + info.duration_days);
  else { now.setTime(new Date(member.expiry_date).getTime()); now.setDate(now.getDate() + info.duration_days); }
  return { expiry: now.toISOString(), maxPorts: info.max_ports };
}

// ซื้อพอร์ตเพิ่มได้เมื่อแพคเกจเดิมเหลือมากกว่า 3 วัน (lifetime = ได้เสมอ)
export function portAddonEligible(member: Member | null): boolean {
  if (!member) return false;
  if (member.package === "none" || member.max_ports <= 0) return false;
  if (member.package === "live_with_us" || member.package === "free_ib" || member.package === "ib_folio") return true;
  if (!member.expiry_date) return false;
  const days = (new Date(member.expiry_date).getTime() - Date.now()) / 86400000;
  return days > 3;
}

// เพิ่มพอร์ตในแพคเกจเดิม (คงแพคเกจ + วันหมดอายุเดิม)
export async function activatePortAddon(email: string): Promise<number> {
  const m = await getMemberByEmail(email);
  if (!m) throw new Error("Member not found");
  const newMax = (m.max_ports || 0) + PORT_ADDON_PORTS;
  await updateMemberPackage(email, m.package, newMax, m.expiry_date || "");
  return newMax;
}

// ═══════════ Ports ═══════════

export async function getAllPorts(): Promise<Port[]> {
  const { data } = await supabase.from("ports").select("*").order("created_at");
  return (data || []) as Port[];
}
export async function getPortsByEmail(email: string): Promise<Port[]> {
  const { data } = await supabase.from("ports").select("*").eq("member_email", email).order("created_at");
  return (data || []) as Port[];
}
// Stamp last_check = now() when the EA verifies this port (real usage signal).
export async function touchPortCheck(id: string): Promise<void> {
  await supabase.from("ports").update({ last_check: new Date().toISOString() }).eq("id", id);
}
export async function addPort(email: string, account: string, broker: string, maxPorts?: number, expiryDate?: string | null): Promise<Port> {
  if (maxPorts !== undefined) { const all = await getPortsByEmail(email); if (all.length >= maxPorts) throw new Error("โควต้าเต็มแล้ว (" + maxPorts + " พอร์ต)"); }
  const row: Record<string, unknown> = { member_email: email, mt5_account: account, mt5_broker: broker };
  if (expiryDate) row.expiry_date = expiryDate;
  const { data, error } = await supabase.from("ports").insert(row).select().single();
  if (error) throw new Error(error.message);
  return data as Port;
}
export async function deletePort(id: string, email: string): Promise<{ deletedFromPortSystems: boolean; vpsId?: string; mt5Account: string }> {
  const p = await supabase.from("ports").select("mt5_account").eq("id", id).single();
  const mt5Account = (p.data as any)?.mt5_account || "";
  let deletedFromPortSystems = false;
  if (mt5Account) {
    const { data: ps } = await supabase.from("port_systems").select("id").eq("mt5_account", mt5Account).single();
    if (ps) { await supabase.from("port_systems").delete().eq("id", ps.id); deletedFromPortSystems = true; }
  }
  await supabase.from("ports").delete().eq("id", id).eq("member_email", email);
  return { deletedFromPortSystems, mt5Account };
}
export async function removePort(id: string): Promise<void> {
  await supabase.from("ports").update({ status: "removed" }).eq("id", id);
}
// ponytail: ค้นหาด้วยเลขพอร์ตเท่านั้น — ชื่อ broker จาก EA กับที่ผู้ใช้เลือกไม่ตรงกันบ่อย
export async function findPortByAccount(account: string): Promise<Port | null> {
  const { data } = await supabase
    .from("ports")
    .select("*")
    .eq("mt5_account", account)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1);
  return (data?.[0] as Port) || null;
}

// ═══════════ Payments ═══════════

export async function getAllPayments(): Promise<Payment[]> {
  const { data } = await supabase.from("payments").select("*").order("created_at", { ascending: false }).limit(200);
  return (data || []) as Payment[];
}
export async function createPayment(email: string, pkg: PackageType, amount: number, qrPayload?: string, agentCode?: string, agentCommission?: number): Promise<Payment> {
  const { data } = await supabase.from("payments").insert({
    email, package: pkg, amount, satang: 0, qr_payload: qrPayload || null,
    agent_code: agentCode || null, agent_commission: agentCommission || null,
  }).select().single();
  return data as Payment;
}
export async function getPaymentById(id: string): Promise<Payment | null> {
  const { data } = await supabase.from("payments").select("*").eq("id", id).single();
  return data as Payment | null;
}
export async function markPaymentPaid(id: string): Promise<void> {
  await supabase.from("payments").update({ status: "paid", paid_at: new Date().toISOString() }).eq("id", id);
}
export async function markPaymentFailed(txnId: string): Promise<Payment> {
  const payment = await getPaymentById(txnId);
  if (!payment) throw new Error("Payment not found");
  await supabase.from("payments").update({ status: "failed" }).eq("id", txnId);
  return payment;
}
export async function cancelPayment(id: string): Promise<void> {
  await supabase.from("payments").update({ status: "failed" }).eq("id", id);
}
export async function getPaymentsByEmail(email: string): Promise<Payment[]> {
  const { data } = await supabase.from("payments").select("*").eq("email", email).order("created_at", { ascending: false });
  return (data || []) as Payment[];
}

// ═══════════ Whitelist ═══════════

export async function getAllWhitelist(): Promise<{ name: string; broker: string; created_at: string }[]> {
  const { data } = await supabase.from("whitelist").select("*").order("created_at");
  return (data || []) as any[];
}
export function checkWhitelist(wl: { name: string; broker: string }[], name: string, broker: string): boolean {
  const inputWords = name.trim().toLowerCase().split(/\s+/).sort();
  const brokerLower = broker.trim().toLowerCase();
  return wl.some((w) => {
    const wlWords = w.name.trim().toLowerCase().split(/\s+/).sort();
    const nameMatch = inputWords.length === wlWords.length && inputWords.every((word, i) => word === wlWords[i]);
    const wlBroker = w.broker.trim().toLowerCase();
    const brokerMatch = brokerLower.includes(wlBroker) || wlBroker.includes(brokerLower);
    return nameMatch && brokerMatch;
  });
}
export async function addWhitelist(name: string, broker: string): Promise<void> {
  await supabase.from("whitelist").insert({ name, broker });
}
export async function removeWhitelist(idx: number): Promise<void> {
  const all = await getAllWhitelist();
  if (idx >= 0 && idx < all.length)
    await supabase.from("whitelist").delete().eq("name", all[idx].name).eq("broker", all[idx].broker);
}

// ═══════════ Portfolio ═══════════

export async function getPortfolioByEmail(email: string): Promise<PortfolioAccount[]> {
  const { data } = await supabase.from("portfolio").select("*").eq("member_email", email).order("created_at");
  return (data || []) as PortfolioAccount[];
}
// ponytail: portfolio quota — admin=30, max 5 for others, free/freenew/none/expired=0
export function getPortfolioQuota(member: Member | null): number {
  if (!member) return 0;
  const pkg = member.package as PackageType;
  const isExpired = member.expiry_date ? new Date(member.expiry_date) <= new Date() : false;
  if (!pkg || pkg === "none") return 0;
  if (pkg === "free" || pkg === "freenew") return 0;
  if (isExpired) return 0;
  if (pkg === "admin") return 30;
  if (pkg === "ib_folio") return 5;
  return Math.min(PACKAGES[pkg]?.max_ports ?? 0, 5);
}
export async function addPortfolioAccount(email: string, mt5Account: string, broker: string): Promise<PortfolioAccount> {
  const { data } = await supabase.from("portfolio").insert({ member_email: email, mt5_account: mt5Account, broker }).select().single();
  return data as PortfolioAccount;
}
export async function deletePortfolioAccount(id: string, email: string): Promise<void> {
  await supabase.from("portfolio").delete().eq("id", id).eq("member_email", email);
}
export async function updatePortfolioBalance(id: string, balance: number, floatingPl: number, totalProfit: number): Promise<void> {
  await supabase.from("portfolio").update({ balance, floating_pl: floatingPl, total_profit: totalProfit, last_updated: new Date().toISOString() }).eq("id", id);
}
export async function pushPortfolioData(mt5Account: string, data: { balance?: number; floating_pl?: number; total_profit?: number; broker?: string; margin_level?: number; open_positions?: number; growth_pct?: number }): Promise<boolean> {
  // ponytail: update-first — 1 query ในกรณีปกติ (พอร์ตถูกเพิ่มแล้ว) insert เฉพาะกรณีไม่มี
  // ponytail: partial update — only touch fields the EA actually sent (realtime skips total_profit)
  const updates: Record<string, unknown> = { last_updated: new Date().toISOString() };
  if (data.balance !== undefined) updates.balance = data.balance;
  if (data.floating_pl !== undefined) updates.floating_pl = data.floating_pl;
  if (data.total_profit !== undefined) updates.total_profit = data.total_profit;
  if (data.margin_level !== undefined) updates.margin_level = data.margin_level;
  if (data.open_positions !== undefined) updates.open_positions = data.open_positions;
  if (data.growth_pct !== undefined) updates.growth_pct = data.growth_pct;
  if (data.broker !== undefined) updates.broker = data.broker;
  const { data: updatedRows } = await supabase.from("portfolio")
    .update(updates)
    .eq("mt5_account", mt5Account)
    .neq("member_email", "")
    .select("id");
  return !!(updatedRows && updatedRows.length > 0);
}

// ═══════════ Brokers ═══════════

export async function getAllBrokers(): Promise<string[]> {
  const { data } = await supabase.from("brokers").select("broker").order("broker");
  return (data || []).map((r: any) => r.broker);
}

// ═══════════ Agents ═══════════

export async function getAllAgents(): Promise<Agent[]> {
  const { data } = await supabase.from("agents").select("*").order("created_at");
  return (data || []) as Agent[];
}
export async function getAgentByCode(code: string): Promise<Agent | null> {
  const { data } = await supabase.from("agents").select("*").ilike("agent_code", code.trim()).single();
  return data as Agent | null;
}
export async function getAgentByEmail(email: string): Promise<Agent | null> {
  const { data } = await supabase.from("agents").select("*").eq("email", email).single();
  return data as Agent | null;
}
export async function saveAgent(agent: Agent): Promise<void> {
  await supabase.from("agents").upsert(agent);
}
export async function deleteAgent(code: string): Promise<void> {
  await supabase.from("agents").delete().eq("agent_code", code);
}
export async function addAgentCommission(code: string, amount: number): Promise<void> {
  const ag = await getAgentByCode(code); if (!ag) return;
  await supabase.from("agents").update({ commission_earned: ag.commission_earned + amount }).eq("agent_code", code);
  // ponytail: track in commissions table for MLM audit + reconcile
  await supabase.from("commissions").insert({
    agent_code: code, amount, level: 1, source: "direct",
  });
}

// ── Ponytail: MLM commission — uplinePool 5% flat, depth-based 70/30 split ──
const UPLINE_POOL_PCT = 0.05;   // 5% of (saleAmount - commission)
const NEW_CUSTOMER_BONUS = 50;  // THB

export async function distributeCommission(
  saleAmount: number,       // already-discounted, THB
  sellingAgentCode: string,
  isVps: boolean,
  isNewCustomer: boolean
): Promise<void> {
  if (process.env.MLM_ENABLED !== "true") return;
  try {
    const seller = await getAgentByCode(sellingAgentCode);
    if (!seller) return;
    const pct = isVps ? seller.commission_vps_percent : seller.commission_percent;
    if (pct <= 0) return;
    const commission = Math.round(saleAmount * (pct / 100) * 100) / 100;
    const remaining = saleAmount - commission;
    const uplinePool = Math.round(remaining * UPLINE_POOL_PCT * 100) / 100;
    if (uplinePool <= 0.01) return;
    const chain: string[] = [];
    let current: string | null = seller.parent_code || null;
    while (current && chain.length < 2) {
      const ag = await getAgentByCode(current);
      if (!ag) break;
      chain.push(current);
      current = ag.parent_code || null;
    }
    if (chain.length === 0) { /* depth 1 — no upline */ }
    else if (chain.length === 1) {
      await addAgentCommission(chain[0], uplinePool);
      const { data: l } = await supabase.from("commissions")
        .select("id").eq("agent_code", chain[0])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (l) await supabase.from("commissions").update({ level: 2, source: "upline" }).eq("id", l.id);
    } else {
      const parentAmt = Math.round(uplinePool * 0.70 * 100) / 100;
      const gpAmt = Math.round(uplinePool * 0.30 * 100) / 100;
      await addAgentCommission(chain[0], parentAmt);
      const { data: l1 } = await supabase.from("commissions")
        .select("id").eq("agent_code", chain[0])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (l1) await supabase.from("commissions").update({ level: 2, source: "upline" }).eq("id", l1.id);
      await addAgentCommission(chain[1], gpAmt);
      const { data: l2 } = await supabase.from("commissions")
        .select("id").eq("agent_code", chain[1])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (l2) await supabase.from("commissions").update({ level: 3, source: "upline" }).eq("id", l2.id);
    }
    if (isNewCustomer && NEW_CUSTOMER_BONUS > 0) {
      await supabase.from("commissions").insert({
        agent_code: sellingAgentCode, amount: NEW_CUSTOMER_BONUS, level: 0, source: "new_customer_bonus",
      });
      const sa = await getAgentByCode(sellingAgentCode);
      if (sa) await supabase.from("agents").update({
        commission_earned: sa.commission_earned + NEW_CUSTOMER_BONUS,
      }).eq("agent_code", sellingAgentCode);
    }
  } catch (e) {
    console.error("[MLM] distributeCommission failed:", e);
  }
}
export async function markAgentCommissionPaid(code: string): Promise<void> {
  const ag = await getAgentByCode(code); if (!ag) throw new Error("Agent not found");
  await supabase.from("agents").update({ commission_paid: ag.commission_earned }).eq("agent_code", code);
}
export async function getPaymentsByAgentCode(code: string): Promise<Payment[]> {
  const { data } = await supabase.from("payments").select("*").ilike("agent_code", code).eq("status", "paid").order("created_at", { ascending: false });
  return (data || []) as Payment[];
}
export async function reconcileAgentCommission(code: string): Promise<void> {
  // ponytail: MLM — earned comes from commissions table now (includes upline + direct + bonus)
  const { data: c } = await supabase.from("commissions").select("amount").eq("agent_code", code);
  const commEarned = (c || []).reduce((s, x) => s + (Number(x.amount) || 0), 0);

  // ponytail: also sum from payments.agent_commission for direct sales (backward compat)
  const { data: p } = await supabase.from("payments").select("agent_commission").eq("status", "paid").ilike("agent_code", code);
  const paymentEarned = (p || []).reduce((s, x) => s + (Number(x.agent_commission) || 0), 0);

  // ponytail: MAX guard — never let reconcile accidentally zero out existing earnings
  const ag = await getAgentByCode(code);
  const earned = Math.max(commEarned, paymentEarned, ag?.commission_earned || 0);

  const { data: w } = await supabase.from("agent_withdrawals").select("amount").eq("agent_code", code).eq("status", "paid");
  const paid = (w || []).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  await supabase.from("agents").update({ commission_earned: earned, commission_paid: paid }).eq("agent_code", code);
}

// ═══════════ Withdrawals ═══════════

export async function createWithdrawal(agent: Agent, amount: number): Promise<AgentWithdrawal> {
  const { data: pw } = await supabase.from("agent_withdrawals").select("amount").eq("agent_code", agent.agent_code).eq("status", "pending");
  const ps = (pw || []).reduce((s, w) => s + (w.amount || 0), 0);
  const avail = agent.commission_earned - agent.commission_paid - ps;
  if (amount < 0.01 || amount > avail) throw new Error("ยอดถอนไม่ถูกต้อง (คงเหลือ " + avail.toFixed(2) + ")");
  const { data } = await supabase.from("agent_withdrawals").insert({
    id: uuidv4(), agent_code: agent.agent_code, amount, status: "pending",
    bank_name: agent.bank_name, bank_account: agent.bank_account,
  }).select().single();
  return data as AgentWithdrawal;
}
export async function getWithdrawals(agent_code: string): Promise<AgentWithdrawal[]> {
  const { data } = await supabase.from("agent_withdrawals").select("*").eq("agent_code", agent_code).order("created_at", { ascending: false });
  return (data || []) as AgentWithdrawal[];
}
export async function getAllWithdrawals(): Promise<AgentWithdrawal[]> {
  const { data } = await supabase.from("agent_withdrawals").select("*").order("created_at", { ascending: false });
  return (data || []) as AgentWithdrawal[];
}
export async function markWithdrawalPaid(wdId: string): Promise<void> {
  const { data: wd } = await supabase.from("agent_withdrawals").select("*").eq("id", wdId).single();
  if (!wd) throw new Error("Not found");
  await supabase.from("agent_withdrawals").update({ status: "paid", paid_at: new Date().toISOString() }).eq("id", wdId);
  const { data: ag } = await supabase.from("agents").select("commission_paid").eq("agent_code", wd.agent_code).single();
  if (ag) await supabase.from("agents").update({ commission_paid: ag.commission_paid + wd.amount }).eq("agent_code", wd.agent_code);
}

// ═══════════ Crypto ═══════════

export async function getWallet(email: string): Promise<{ email: string; usdt_balance: number; updated_at: string }> {
  const { data } = await supabase.from("crypto_wallets").select("*").eq("email", email).single();
  if (data) return data as any;
  const w = { email, usdt_balance: 0, updated_at: new Date().toISOString() };
  await supabase.from("crypto_wallets").insert(w);
  return w;
}
export async function creditBalance(email: string, amount: number): Promise<number> {
  const w = await getWallet(email);
  const nb = w.usdt_balance + amount;
  await supabase.from("crypto_wallets").update({ usdt_balance: nb, updated_at: new Date().toISOString() }).eq("email", email);
  return nb;
}
export async function deductBalance(email: string, amount: number): Promise<number> {
  const w = await getWallet(email);
  if (w.usdt_balance < amount) throw new Error("ยอดเงินไม่พอ");
  const nb = w.usdt_balance - amount;
  await supabase.from("crypto_wallets").update({ usdt_balance: nb, updated_at: new Date().toISOString() }).eq("email", email);
  return nb;
}
export async function getAllTopups(): Promise<any[]> {
  const { data } = await supabase.from("crypto_topups").select("*").order("created_at", { ascending: false });
  return data || [];
}
export async function createTopup(email: string, network: string, walletAddress: string, amount: number, expiresAt: string): Promise<any> {
  const { data } = await supabase.from("crypto_topups").insert({
    id: uuidv4(), email, network, wallet_address: walletAddress, amount, expires_at: expiresAt,
  }).select().single();
  return data;
}
export async function markTopupPaid(id: string, txid: string): Promise<void> {
  await supabase.from("crypto_topups").update({ status: "paid", txid, paid_at: new Date().toISOString() }).eq("id", id);
}
export async function cancelTopup(id: string): Promise<void> {
  await supabase.from("crypto_topups").update({ status: "failed" }).eq("id", id);
}
export async function purchasePackage(email: string, pkg: PackageType, agent_code?: string): Promise<{ memberName: string; packageLabel: string; expiryDate: string; newBalance: number }> {
  let price = PACKAGES[pkg]?.price || 0;
  let agentCommission = 0;
  if (agent_code) {
    const ag = await getAgentByCode(agent_code);
    if (ag) {
      const isVps = pkg === "ib_vps_2200";
      price = Math.round(price * (1 - (isVps ? ag.discount_vps_percent : ag.discount_percent) / 100) * 100) / 100;
      agentCommission = Math.round(price * ((isVps ? ag.commission_vps_percent : ag.commission_percent) / 100) * 100) / 100;
    }
  }
  const newBalance = await deductBalance(email, price);
  const member = await getMemberByEmail(email); if (!member) throw new Error("Member not found");
  const isExpired = member.expiry_date ? new Date(member.expiry_date) <= new Date() : false;
  const { allowed, reason } = await canUpgrade(member.package, pkg, isExpired);
  if (!allowed) throw new Error(reason || "Cannot upgrade");
  const { expiry, maxPorts } = calculateNewExpiry(member, pkg);
  const pkgInfo = PACKAGES[pkg];
  if (pkg === "ib_vps_2200") {
    const ae = new Date(); ae.setFullYear(ae.getFullYear() + 1);
    await setAddonIbVpsExpiry(email, ae.toISOString());
    if (agentCommission > 0 && agent_code) await addAgentCommission(agent_code, agentCommission);
    return { memberName: member.name, packageLabel: pkgInfo.label, expiryDate: ae.toISOString(), newBalance };
  }
  await updateMemberPackage(email, pkg, maxPorts, expiry);
  if (agentCommission > 0 && agent_code) await addAgentCommission(agent_code, agentCommission);
  return { memberName: member.name, packageLabel: pkgInfo.label, expiryDate: expiry, newBalance };
}

// ═══════════ Port Systems ═══════════

export async function getAllPortSystems(): Promise<PortSystem[]> {
  const { data } = await supabase.from("port_systems").select("*").order("created_at");
  return (data || []) as PortSystem[];
}
export async function savePortSystem(sys: PortSystem): Promise<void> {
  const ex = (await getAllPortSystems()).find(s => s.port_id === sys.port_id);
  if (ex) await supabase.from("port_systems").update(sys).eq("id", ex.id);
  else await supabase.from("port_systems").insert(sys);
}
export async function getSystemsByPort(portId: string): Promise<PortSystem | null> {
  const { data } = await supabase.from("port_systems").select("*").eq("port_id", portId).single();
  return (data as PortSystem) || null;
}
// aliases for backward compat
export const getPortSystems = getSystemsByPort;
export async function setPortSystems(portId: string, memberEmail: string, mt5Account: string, broker: string, systems: string, password?: string, multiplier?: string, vpsId?: string): Promise<PortSystem> {
  const ex = await getSystemsByPort(mt5Account);
  const sys: PortSystem = {
    id: ex?.id || uuidv4(), port_id: portId, member_email: memberEmail, mt5_account: mt5Account,
    broker: broker || "", systems, password: password || "", multiplier: multiplier || "1.0", vps_id: vpsId || "",
    status: "active", heartbeat: new Date().toISOString(), updated_at: new Date().toISOString(),
    created_at: ex?.created_at || new Date().toISOString(),
  };
  await savePortSystem(sys);
  return sys;
}

// ═══════════ Payment Approval (batch) ═══════════

export async function approvePaymentAndUpgrade(txnId: string): Promise<{ memberEmail: string; memberName: string; packageLabel: string; expiryDate: string }> {
  const payment = await getPaymentById(txnId);
  if (!payment) throw new Error("Payment not found");
  if (payment.status !== "pending") throw new Error("Payment already processed");
  const member = await getMemberByEmail(payment.email);
  if (!member) throw new Error("Member not found");
  const pkg = payment.package as PackageType;
  const pkgInfo = PACKAGES[pkg];
  await markPaymentPaid(txnId);

  if (pkg === "ib_vps_2200") {
    const ae = new Date(); ae.setFullYear(ae.getFullYear() + 1); const es = ae.toISOString();
    await setAddonIbVpsExpiry(payment.email, es);
    if (payment.agent_code && payment.agent_commission && payment.agent_commission > 0)
      await addAgentCommission(payment.agent_code, payment.agent_commission);
    const { sendPaymentSuccessEmail } = await import("./mail");
    const { notifyVpsOrder } = await import("./notify");
    sendPaymentSuccessEmail(payment.email, member.name, pkgInfo.label, es).catch(() => {});
    notifyVpsOrder(payment.email, member.name, pkgInfo.label, es, txnId).catch(() => {});
    return { memberEmail: payment.email, memberName: member.name, packageLabel: pkgInfo.label, expiryDate: es };
  }

  const isExpired = member.expiry_date ? new Date(member.expiry_date) <= new Date() : false;
  const { expiry, maxPorts } = calculateNewExpiry(member, pkg);
  await updateMemberPackage(payment.email, pkg, maxPorts, expiry);
  if (payment.agent_code && payment.agent_commission && payment.agent_commission > 0)
    await addAgentCommission(payment.agent_code, payment.agent_commission);
  const { sendPaymentSuccessEmail } = await import("./mail");
  sendPaymentSuccessEmail(payment.email, member.name, pkgInfo.label, expiry).catch(() => {});
  return { memberEmail: payment.email, memberName: member.name, packageLabel: pkgInfo.label, expiryDate: expiry };
}

// ═══════════ EA Version / EasySlip (keep in sheets.ts for now) ═══════════

export async function getEaVersion(): Promise<string | null> {
  const { getEaVersion: f } = await import("./sheets");
  return f();
}
export async function getEasySlipApiKey(): Promise<string> {
  const { getEasySlipApiKey: f } = await import("./sheets");
  return f();
}