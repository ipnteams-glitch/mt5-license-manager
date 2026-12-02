import { findPortByAccount, getMemberByEmail, getAllWhitelist, checkWhitelist, getAllPorts, touchPortCheck } from "@/lib/supabase";
import { PACKAGES, hasPermanentPortEntitlement } from "@/types";
import { signLicense } from "@/lib/license-sign";
import { NextResponse } from "next/server";

// GET /api/verify-port?account=12345678&name=xxx&broker=yyy
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const account = searchParams.get("account");
  const name = searchParams.get("name") || "";
  const broker = searchParams.get("broker") || "";

  if (!account) {
    return NextResponse.json({ valid: false, reason: "ต้องระบุ account number" }, { status: 400 });
  }

  // Whitelist — ไม่จำกัดพอร์ต ไม่หมดอายุ
  if (name && broker) {
    const whitelist = await getAllWhitelist();
    if (checkWhitelist(whitelist, name, broker)) {
      return NextResponse.json({
        valid: true,
        email: "whitelist",
        package: "Whitelist VIP",
        package_key: "whitelist",
        expiry_date: "2099-12-31",
        days_left: 9999,
        sig: signLicense(account, "2099-12-31"),
      });
    }
  }

  try {
    const port = await findPortByAccount(account);

    if (!port) {
      return NextResponse.json({
        valid: false,
        reason: "ไม่พบพอร์ตนี้ในระบบ",
      });
    }

    // เช็คแพคเกจสมาชิก
    const member = await getMemberByEmail(port.member_email);
    if (!member) {
      return NextResponse.json({
        valid: false,
        reason: "ไม่พบข้อมูลสมาชิก",
      });
    }

    // เช็คแพคเกจ
    if (member.package === "none" || member.max_ports <= 0) {
      return NextResponse.json({
        valid: false,
        email: member.email,
        package: member.package,
        reason: "สมาชิกไม่มีแพคเกจ",
      });
    }

    // คำนวณวันหมดอายุ — ใช้ตัวที่ใกล้กว่าระหว่างแพคเกจหลักกับวันหมดอายุเฉพาะพอร์ต
    const nowMs = Date.now();
    const memberExpiryMs = member.expiry_date ? new Date(member.expiry_date).getTime() : null;
    const memberDaysLeft = memberExpiryMs ? Math.ceil((memberExpiryMs - nowMs) / 86400000) : 0;
    const portExpiryMs = port.expiry_date ? new Date(port.expiry_date).getTime() : null;
    const portDaysLeft = portExpiryMs ? Math.ceil((portExpiryMs - nowMs) / 86400000) : null;
    const effectiveExpiryMs =
      [memberExpiryMs, portExpiryMs]
        .filter((v): v is number => v !== null && Number.isFinite(v))
        .sort((a, b) => a - b)[0] ?? null;
    let daysLeft = effectiveExpiryMs !== null ? Math.ceil((effectiveExpiryMs - nowMs) / 86400000) : 0;

    // วันหมดอายุเฉพาะพอร์ตถูกตั้งไว้และเลยวันแล้ว
    if (portDaysLeft !== null && portDaysLeft <= 0) {
      return NextResponse.json({
        valid: false,
        email: member.email,
        package: member.package,
        package_key: member.package,
        expiry_date: port.expiry_date,
        days_left: 0,
        reason: "พอร์ตนี้หมดอายุแล้ว — กรุณาต่ออายุพอร์ต",
      });
    }

    // หาพอร์ตที่ active ของสมาชิกนี้ เรียงตามวันที่สร้าง (เก่าสุด = index 0)
    const allPorts = await getAllPorts();
    const memberPorts = allPorts
      .filter(p => p.member_email === member.email && p.status === "active")
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    const portIndex = memberPorts.findIndex(p => p.mt5_account === account);
    const isFirstPort = portIndex === 0;

    // แพคเกจตลอดชีพ (ไม่มีวันหมดอายุจริง) — ไม่เข้าเงื่อนไขหมดอายุ
    const isLifetimePkg =
      member.package === "admin" ||
      member.package === "free_ib" ||
      member.package === "live_with_us" ||
      member.package === "ib_folio";

    // ── หลังหมดอายุ ──
    // พอร์ตถาวร 1 พอร์ต = สิทธิ์โปรฟรีเก่า (package "free" หรือ flag legacy_free_port)
    // แพคเกจอื่นที่หมดอายุ (รวมฟรีใหม่ "freenew" และแพคเกจที่ซื้อ) ถูกปฏิเสธทุกพอร์ต
    const permanentEntitled = hasPermanentPortEntitlement(member);
    if (daysLeft <= 0 && !isLifetimePkg) {
      // พอร์ตแรกถาวรเฉพาะเมื่อไม่ได้ตั้งวันหมดอายุเฉพาะพอร์ตไว้
      if (permanentEntitled && isFirstPort && portDaysLeft === null) {
        daysLeft = 9999; // พอร์ตแรก: ผ่าน (ถาวร)
      } else {
        return NextResponse.json({
          valid: false,
          email: member.email,
          package: member.package,
          package_key: member.package,
          expiry_date: member.expiry_date,
          days_left: 0,
          reason: permanentEntitled
            ? "แพคเกจหมดอายุ — พอร์ตแรกใช้ฟรีถาวร ต้องการเพิ่มพอร์ต กรุณาต่ออายุ"
            : "แพคเกจหมดอายุ — กรุณาต่ออายุเพื่อใช้งานต่อ",
        });
      }
    }

    // ── ตรวจสอบโควต้าพอร์ต: ไม่อนุญาตเกิน max_ports ──
    if (portIndex >= member.max_ports && member.package !== "admin") {
      return NextResponse.json({
        valid: false,
        email: member.email,
        package: member.package,
        package_key: member.package,
        expiry_date: member.expiry_date,
        days_left: daysLeft,
        reason: "เกินโควต้าพอร์ต — แพคเกจของคุณใช้ได้ " + member.max_ports + " พอร์ต กรุณาอัปเกรดเพื่อเพิ่มพอร์ต",
      });
    }

    // ผ่านทุกเงื่อนไข — stamp last_check เป็นสัญญาณการใช้งานจริง
    await touchPortCheck(port.id);
    const pkgInfo = PACKAGES[member.package];
    // ponytail: permanent first port = legacy free promo entitlement
    const expiryOut = (isFirstPort && permanentEntitled && portDaysLeft === null)
      ? "LifeTime"
      : (effectiveExpiryMs !== null ? new Date(effectiveExpiryMs).toISOString().slice(0, 10) : "");
    return NextResponse.json({
      valid: true,
      email: member.email,
      package: pkgInfo?.name_en || member.package,
      package_key: member.package,
      expiry_date: expiryOut,
      days_left: daysLeft,
      sig: signLicense(account, expiryOut),
    });
  } catch (err: any) {
    return NextResponse.json(
      { valid: false, reason: `Server error: ${err.message}` },
      { status: 500 }
    );
  }
}