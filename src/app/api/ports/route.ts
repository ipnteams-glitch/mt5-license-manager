import { auth } from "@/lib/auth";
import { addPort, deletePort, getAllPorts, getMemberByEmail, getPortsByEmail, getPortSystems } from "@/lib/supabase";
import { hasPermanentPortEntitlement } from "@/types";
import { NextResponse } from "next/server";

// POST /api/ports — เพิ่มพอร์ต MT5
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.email) {
    return NextResponse.json({ error: "กรุณาล็อคอินก่อน" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const mt5_account = String(body.mt5_account ?? "").trim();
    const mt5_broker = String(body.mt5_broker ?? "").trim();
    const expiryRaw = String(body.expiry_date ?? "").trim();

    if (!mt5_account) {
      return NextResponse.json({ error: "กรุณากรอกหมายเลขพอร์ต MT5" }, { status: 400 });
    }

    // เช็คเฉพาะเลขพอร์ต (ไม่เช็คโบรกเกอร์) — 1 เลขพอร์ตผูกได้กับสมาชิกเดียว
    const allPorts = await getAllPorts();
    const duplicate = allPorts.find(p => p.mt5_account === mt5_account && p.status === "active");
    if (duplicate) {
      return NextResponse.json({ error: "หมายเลขพอร์ต MT5 นี้ถูกลงทะเบียนแล้ว — กรุณาใช้หมายเลขอื่น" }, { status: 409 });
    }

    // ดึงข้อมูลสมาชิกเพื่อเช็คโควต้า
    const member = await getMemberByEmail(session.user.email);
    if (!member) {
      return NextResponse.json({ error: "ไม่พบข้อมูลสมาชิก" }, { status: 404 });
    }

    if (member.max_ports <= 0) {
      return NextResponse.json({ error: "คุณยังไม่มีแพคเกจ — ติดต่อแอดมิน" }, { status: 403 });
    }

    // เช็ควันหมดอายุ
    // ── permanent-port entitlement ──
    // พอร์ตถาวร 1 พอร์ต = สิทธิ์โปรฟรีเก่า (package "free" หรือ flag legacy_free_port)
    // ลูกค้าเก่าที่หมดอายุและลบพอร์ตถาวรแล้ว ยังเพิ่มกลับได้ 1 พอร์ต
    // โดยไม่ต้องต่ออายุ แพคเกจอื่นที่หมดอายุถูกปฏิเสธ
    let expiredPermanentReadd = false;
    if (member.package !== "admin" && member.expiry_date) {
      const expiry = new Date(member.expiry_date);
      if (expiry <= new Date()) {
        const hasPermanentPort = hasPermanentPortEntitlement(member);
        const existing = await getPortsByEmail(session.user.email);
        const activeCount = existing.filter(p => p.status === "active").length;
        if (!hasPermanentPort || activeCount >= 1) {
          return NextResponse.json({ error: "แพคเกจของคุณหมดอายุแล้ว — ติดต่อแอดมินเพื่อต่ออายุ" }, { status: 403 });
        }
        // อนุญาตเพิ่มพอร์ตถาวรกลับ 1 พอร์ต (ข้ามโควต้า max_ports ของแพคเกจเดิม)
        expiredPermanentReadd = true;
      }
    }

    // ── วันหมดอายุเฉพาะพอร์ต (ต้องไม่เกินแพคเกจหลัก) ──
    let portExpiry: string | null = null;
    if (expiryRaw) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryRaw)) {
        return NextResponse.json({ error: "รูปแบบวันหมดอายุไม่ถูกต้อง (YYYY-MM-DD)" }, { status: 400 });
      }
      // ตั้งเป็นสิ้นวันตามเวลาไทย
      const expMs = new Date(expiryRaw + "T23:59:59+07:00").getTime();
      if (!Number.isFinite(expMs)) {
        return NextResponse.json({ error: "วันหมดอายุไม่ถูกต้อง" }, { status: 400 });
      }
      if (expMs <= Date.now()) {
        return NextResponse.json({ error: "วันหมดอายุพอร์ตต้องเป็นวันในอนาคต" }, { status: 400 });
      }
      if (member.package !== "admin" && member.expiry_date) {
        const pkgDate = new Date(member.expiry_date).toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
        if (expiryRaw > pkgDate) {
          const pkgDisplay = pkgDate.split("-").reverse().join("/");
          return NextResponse.json({ error: `วันหมดอายุพอร์ตต้องไม่เกินแพคเกจหลัก (${pkgDisplay})` }, { status: 400 });
        }
      }
      portExpiry = new Date(expMs).toISOString();
    }

    const port = await addPort(
      session.user.email,
      mt5_account,
      mt5_broker,
      expiredPermanentReadd ? undefined : member.max_ports,
      portExpiry
    );

    return NextResponse.json({ success: true, port });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}

// DELETE /api/ports?id=xxx — ลบพอร์ต MT5
export async function DELETE(req: Request) {
  const session = await auth();
  if (!session?.user?.email) {
    return NextResponse.json({ error: "กรุณาล็อคอินก่อน" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const portId = searchParams.get("id");

  if (!portId) {
    return NextResponse.json({ error: "ต้องระบุ port id" }, { status: 400 });
  }

  try {
    // Check port_systems BEFORE deleting (for Telegram notification)
    let preDeletePs = null;
    try {
      const allPorts = await getAllPorts();
      const port = allPorts.find(p => p.id === portId);
      if (port) {
        preDeletePs = await getPortSystems(port.mt5_account);
      }
    } catch {}

    const result = await deletePort(portId, session.user.email);

    // แจ้ง Telegram ถ้าพอร์ตนี้เคยอยู่ใน port_systems (ไม่ต้องรอ cascade สำเร็จ)
    if (preDeletePs || result.deletedFromPortSystems) {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      const chatId = process.env.TELEGRAM_CHAT_ID;
      if (token && chatId) {
        const msg = `🗑 <b>Port Removed</b>\n\nUser: ${session.user.email}\nAccount: <code>${result.mt5Account}</code>\nVPS: ${result.vpsId || preDeletePs?.vps_id || "?"}\n\n🔧 Please close terminal on VPS`;
        fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: msg, parse_mode: "HTML" }),
        }).catch(() => {});
      }
    }

    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}