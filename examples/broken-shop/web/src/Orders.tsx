import { useEffect, useState } from "react";
import { request } from "./api";

type Order = { id: string; total: number };

export function Orders({ base }: { base: string }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const load = () => request<Order[]>(base + "/orders").then(setOrders);
  useEffect(() => void load(), [base]);
  const cancel = (order: Order) => request(`${base}/orders/${order.id}/cancel`, {}).then(load);
  return (
    <ul>
      {orders.map((order) => (
        <li key={order.id}>
          {order.total} <button onClick={() => cancel(order)}>Cancel</button>
        </li>
      ))}
    </ul>
  );
}
