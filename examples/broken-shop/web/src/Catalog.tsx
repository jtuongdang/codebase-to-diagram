import { useEffect, useState } from "react";
import { request } from "./api";

type Product = { sku: string; name: string };

export function Catalog({ base }: { base: string }) {
  const [products, setProducts] = useState<Product[]>([]);
  useEffect(() => {
    request<Product[]>(base + "/product").then(setProducts);
  }, [base]);
  return <p>{products.map((product) => product.name).join(", ")}</p>;
}
