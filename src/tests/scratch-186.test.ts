import { parse } from "../parser";
const progs = [
  "def f()\n    i = 3\n",
  "if x\n    pass\n",
  "while True\n    pass\n",
  "for i in range(3)\n    pass\n",
  "x = (1 + 2\n",
  "x = [1,\n",
  "x = 1 +\n",
  "def f(:\n    pass\n",
  "print(1))\n",
  "x = (1]\n",
  "x = (1,\n 2]\n",
  "else:\n    pass\n",
  "x = = 1\n",
  "if True:\npass\n",
  "if True:\n",
  "def f():\n",
  "class A:\nx = 1\n",
  "for i in range(2):\n    pass\nelse:\nx = 1\n",
  "x = 1 +",
  "x = 1\nif x\n",
  "def f():\n    return (\n",
  "try:\nx=1\n",
  "x = $\n",
];
test("p", () => {
  for (const c of progs) {
    try {
      parse(c);
      console.log("PROBE", JSON.stringify(c), "=> ok");
    } catch (e) {
      console.log("PROBE", JSON.stringify(c), "=>", (e as Error).message);
    }
  }
});
