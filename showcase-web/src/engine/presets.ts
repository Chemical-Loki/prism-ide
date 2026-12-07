import type { WorkspaceFile } from './cstSlicer';

export interface WorkspacePreset {
  id: string;
  title: string;
  badge: string;
  description: string;
  taskType: 'edit' | 'fix_error' | 'explain' | 'scaffold';
  activeFile: string;
  cursorLine: number;
  prompt: string;
  paraphrasePrompt: string;
  files: WorkspaceFile[];
}

const PRICING_PY = `"""Tax & promo pricing helpers imported by orders_service.py."""

from dataclasses import dataclass


@dataclass(frozen=True)
class DiscountRule:
    code: str
    percent_off: float
    min_subtotal: float


def lookup_promo_rule(code: str) -> DiscountRule | None:
    rules = {
        "SPRING10": DiscountRule("SPRING10", 0.10, 50.0),
        "VIP25": DiscountRule("VIP25", 0.25, 150.0),
    }
    return rules.get(code.strip().upper())


def compute_tax_amount(subtotal: float, region_code: str) -> float:
    rates = {"US-CA": 0.0825, "US-NY": 0.08875, "EU-DE": 0.19}
    return round(subtotal * rates.get(region_code, 0.05), 2)
`;

const ORDERS_SERVICE_PY = `import logging
import time
from typing import Any
from pricing import DiscountRule, lookup_promo_rule, compute_tax_amount

logger = logging.getLogger("orders")


def normalize_currency(amount: float) -> float:
    """Round currency values using 2-decimal precision."""
    if amount < 0:
        raise ValueError("Currency amount cannot be negative")
    return round(amount, 2)


def validate_shipping_zip(country_code: str, postal_code: str) -> bool:
    code = postal_code.strip()
    if country_code == "US":
        return len(code) in (5, 10) and code.replace("-", "").isdigit()
    return 3 <= len(code) <= 12


def mask_customer_email(email: str) -> str:
    local, _, domain = email.partition("@")
    if not domain:
        return "***"
    prefix = local[:2] if len(local) >= 2 else local[:1]
    return f"{prefix}***@{domain}"


def format_audit_log(actor_id: str, action: str, order_id: str) -> dict[str, Any]:
    return {
        "ts": round(time.time(), 3),
        "actor": actor_id,
        "action": action,
        "order_id": order_id,
    }


def serialize_line_item(sku: str, qty: int, unit_price: float) -> dict[str, Any]:
    if qty <= 0:
        raise ValueError(f"Invalid quantity {qty} for SKU {sku}")
    return {
        "sku": sku.upper(),
        "qty": qty,
        "unit_price": normalize_currency(unit_price),
        "line_total": normalize_currency(qty * unit_price),
    }


class OrderProcessor:
    """Handles checkout calculation, promo validation, and invoice generation."""

    def __init__(self, region_code: str, currency: str = "USD") -> None:
        self.region_code = region_code
        self.currency = currency
        self._processed_ids: set[str] = set()

    def build_cart_items(self, raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for item in raw_items:
            result.append(
                serialize_line_item(
                    sku=str(item["sku"]),
                    qty=int(item["qty"]),
                    unit_price=float(item["unit_price"]),
                )
            )
        return result

    def calculate_subtotal(self, items: list[dict[str, Any]]) -> float:
        total = sum(float(i["line_total"]) for i in items)
        return normalize_currency(total)

    def check_inventory_reservation(self, items: list[dict[str, Any]], stock_map: dict[str, int]) -> list[str]:
        missing: list[str] = []
        for item in items:
            sku = str(item["sku"])
            if stock_map.get(sku, 0) < int(item["qty"]):
                missing.append(sku)
        return missing

    def estimate_shipping_fee(self, subtotal: float, weight_kg: float, express: bool = False) -> float:
        if subtotal >= 200.0 and not express:
            return 0.0
        base = 6.50 + (weight_kg * 1.85)
        if express:
            base *= 1.9
        return normalize_currency(base)

    def apply_promo_discount(self, subtotal: float, promo_code: str | None) -> tuple[float, str | None]:
        """Apply promo code if subtotal meets minimum threshold."""
        if not promo_code:
            return 0.0, None
        rule: DiscountRule | None = lookup_promo_rule(promo_code)
        if rule is None:
            logger.info("Unknown promo code %s", promo_code)
            return 0.0, None
        if subtotal < rule.min_subtotal:
            return 0.0, f"Minimum subtotal \${rule.min_subtotal:.2f} required for {rule.code}"
        discount = normalize_currency(subtotal * rule.percent_off)
        return discount, None

    def compute_loyalty_points(self, net_total: float, tier: str = "standard") -> int:
        multiplier = {"standard": 1, "silver": 2, "gold": 3}.get(tier, 1)
        return max(0, int(net_total) * multiplier)

    def generate_invoice_number(self, order_id: str, customer_id: str) -> str:
        prefix = self.region_code.replace("-", "")
        return f"INV-{prefix}-{customer_id[:4].upper()}-{order_id[-6:]}"

    def record_idempotency(self, order_id: str) -> bool:
        if order_id in self._processed_ids:
            return False
        self._processed_ids.add(order_id)
        return True

    def finalize_checkout(
        self,
        order_id: str,
        customer_id: str,
        raw_items: list[dict[str, Any]],
        weight_kg: float,
        promo_code: str | None = None,
        express: bool = False,
    ) -> dict[str, Any]:
        if not self.record_idempotency(order_id):
            raise RuntimeError(f"Duplicate order submission: {order_id}")
        items = self.build_cart_items(raw_items)
        subtotal = self.calculate_subtotal(items)
        discount, promo_note = self.apply_promo_discount(subtotal, promo_code)
        discounted_subtotal = normalize_currency(max(0.0, subtotal - discount))
        tax = compute_tax_amount(discounted_subtotal, self.region_code)
        shipping = self.estimate_shipping_fee(discounted_subtotal, weight_kg, express=express)
        grand_total = normalize_currency(discounted_subtotal + tax + shipping)
        return {
            "invoice_no": self.generate_invoice_number(order_id, customer_id),
            "currency": self.currency,
            "subtotal": subtotal,
            "discount": discount,
            "promo_note": promo_note,
            "tax": tax,
            "shipping": shipping,
            "grand_total": grand_total,
            "loyalty_points": self.compute_loyalty_points(discounted_subtotal),
        }


def batch_export_summary(invoices: list[dict[str, Any]]) -> dict[str, Any]:
    count = len(invoices)
    revenue = normalize_currency(sum(float(inv.get("grand_total", 0.0)) for inv in invoices))
    avg = normalize_currency(revenue / count) if count else 0.0
    return {"invoice_count": count, "total_revenue": revenue, "average_order": avg}


def reconcile_refund(original_total: float, refunded_amount: float) -> dict[str, Any]:
    net = normalize_currency(max(0.0, original_total - refunded_amount))
    return {"original": normalize_currency(original_total), "refunded": normalize_currency(refunded_amount), "net": net}
`;

const TOKEN_UTILS_PY = `"""HMAC token verification helper imported by session_handler.py."""

import time


def sign_payload(secret: str, payload: str) -> str:
    return f"{secret}:{payload}"


def verify_hmac_signature(secret: str, payload: str, provided_sig: str, expires_at: int) -> bool:
    # BUG: Uses naive equality (timing leak), skips HMAC-SHA256, and ignores expires_at
    expected = sign_payload(secret, payload)
    return expected == provided_sig
`;

const SESSION_HANDLER_PY = `from token_utils import verify_hmac_signature


def authenticate_session(headers: dict[str, str], app_secret: str) -> dict[str, str]:
    token = headers.get("x-session-token", "")
    sig = headers.get("x-session-signature", "")
    expires_at = int(headers.get("x-session-expires", "0"))
    if not verify_hmac_signature(app_secret, token, sig, expires_at):
        raise PermissionError("Invalid or expired session token")
    return {"status": "authenticated", "token": token}
`;

export const WORKSPACE_PRESETS: WorkspacePreset[] = [
  {
    id: 'monolith-slice',
    title: '1. Monolith CST Slice',
    badge: 'Token Pruning',
    description:
      '140+ line service importing pricing.py: click any line to watch Tree-sitter isolate only imports, class/method signatures, and the target method.',
    taskType: 'edit',
    activeFile: 'orders_service.py',
    cursorLine: 95,
    prompt: 'Add cap enforcement (max 50% discount) inside apply_promo_discount and reject negative rules.',
    paraphrasePrompt: 'Enforce a 50% discount ceiling in apply_promo_discount and guard against negative values.',
    files: [
      { path: 'orders_service.py', content: ORDERS_SERVICE_PY },
      { path: 'pricing.py', content: PRICING_PY },
    ],
  },
  {
    id: 'cross-file-bug',
    title: '2. Cross-File Bug Fix',
    badge: 'Multi-File Diff',
    description:
      'session_handler.py calls token_utils.py. Stage a security fix across both files and test Accept / Decline review.',
    taskType: 'fix_error',
    activeFile: 'token_utils.py',
    cursorLine: 11,
    prompt: 'Fix timing-safe HMAC verification and expiration checks across token_utils.py and session_handler.py.',
    paraphrasePrompt: 'Repair HMAC-SHA256 verification and expiry validation across the session and token modules.',
    files: [
      { path: 'session_handler.py', content: SESSION_HANDLER_PY },
      { path: 'token_utils.py', content: TOKEN_UTILS_PY },
    ],
  },
  {
    id: 'scaffold-multifile',
    title: '3. 0-to-1 Multi-File Scaffold',
    badge: 'Scaffold + ZIP',
    description:
      'Generate a fresh multi-file Python project with <<<PRISM_FILE>>> blocks, review every file in Diff View, Accept All, and download .zip.',
    taskType: 'scaffold',
    activeFile: '(empty workspace)',
    cursorLine: 1,
    prompt: 'Build a 2-file Python task runner where main.py imports worker.py and executes queued jobs with summary stats.',
    paraphrasePrompt: 'Create a two-module Python job runner with worker.py imported by main.py.',
    files: [],
  },
];
