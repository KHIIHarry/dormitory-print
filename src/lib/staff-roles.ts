type StaffRoles = {
  role: string;
  capabilities?: readonly string[] | null;
  isSuperAdmin?: boolean;
};

export function canDispatch(capabilities: readonly string[] = []) {
  return capabilities.includes("*") || capabilities.includes("delivery.manage");
}

export function hasCourierRole(staff: StaffRoles) {
  const caps = staff.capabilities ?? [];
  return (
    staff.role === "COURIER" ||
    (staff.role === "ADMIN" &&
      (canDispatch(caps) || caps.includes("courier.execute")))
  );
}

export function staffRoleLabel(staff: StaffRoles) {
  if (staff.isSuperAdmin) return "超级管理员";
  if (staff.role === "COURIER") return "配送员";
  return hasCourierRole(staff) ? "管理员、配送员" : "管理员";
}
