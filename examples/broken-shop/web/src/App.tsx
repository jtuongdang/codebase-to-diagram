import { Catalog } from "./Catalog";
import { Orders } from "./Orders";

export function App({ shop }: { shop: string }) {
  const base = "/v1/shops/" + shop;
  return (
    <main>
      <Catalog base={base} />
      <Orders base={base} />
    </main>
  );
}
