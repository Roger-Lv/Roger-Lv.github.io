"""Reproduce a shipping quote round trip with three proto3 schemas.

Requires protoc on PATH (tested with 29.2) and Python protobuf (7.35.1).
All files are temporary. No server, generated source tree or network required.
"""
from pathlib import Path
import platform
import subprocess
import tempfile

import google.protobuf
from google.protobuf import descriptor_pb2, descriptor_pool, json_format, message_factory

SCHEMA = '''syntax = "proto3";
package shop;
message Quote {
  uint32 order_id = 1;
  uint32 warehouse_id = 2;
  %s
}
'''
FEE = "shipping_fee_cents"
DEFINITIONS = {
    "v0": "",
    "v1": "uint32 shipping_fee_cents = 3;",
    "v2": "optional uint32 shipping_fee_cents = 3;",
}
GOODS = 3980
DEFAULT_FEE = 800


def compile_quote(folder, field):
    # The three systems all use shop.Quote, but know different field definitions.
    (folder / "quote.proto").write_text(SCHEMA % field, encoding="utf-8")
    subprocess.run(["protoc", "--proto_path=.", "--descriptor_set_out=quote.pb",
                    "quote.proto"], cwd=folder, check=True)
    spec = descriptor_pb2.FileDescriptorSet.FromString((folder / "quote.pb").read_bytes())
    pool = descriptor_pool.DescriptorPool()
    pool.Add(spec.file[0])
    return message_factory.GetMessageClass(pool.FindMessageTypeByName("shop.Quote"))


def forward(quote_type, raw, method):
    quote = quote_type.FromString(raw)
    if method == "json":
        text = json_format.MessageToJson(quote)
        quote = json_format.Parse(text, quote_type())
    elif method == "copy":
        duplicate = quote_type()
        duplicate.CopyFrom(quote)
        quote = duplicate
    elif method == "rebuild":
        # Reconstruct exactly the fields understood by v0.
        quote = quote_type(order_id=quote.order_id, warehouse_id=quote.warehouse_id)
    elif method != "binary":
        raise ValueError(method)
    quote.warehouse_id = 7
    return quote.SerializeToString()


def total(quote):
    fee = quote.shipping_fee_cents if quote.HasField(FEE) else DEFAULT_FEE
    return GOODS + fee


def show(value):
    return "absent" if value is None else str(value)


def main():
    print(platform.python_version(), google.protobuf.__version__,
          subprocess.check_output(["protoc", "--version"], text=True).strip())
    with tempfile.TemporaryDirectory() as tmp:
        types = {name: compile_quote(Path(tmp), field)
                 for name, field in DEFINITIONS.items()}

    cases = [
        ("v0", "binary", (None, 0, 500)),
        ("v1", "binary", (None, None, 500)),
        ("v2", "binary", (None, 0, 500)),
        ("v0", "copy", (None, 0, 500)),
        ("v0", "rebuild", (None, None, None)),
        ("v0", "json", (None, None, None)),
        ("v2", "json", (None, 0, 500)),
    ]
    checks = 0
    changed = 0
    for index, fee in enumerate((None, 0, 500)):
        original = types["v2"](order_id=104)
        if fee is not None:
            original.shipping_fee_cents = fee
        raw = original.SerializeToString()
        print(f"\nfee={show(fee)}  input={raw.hex(' ')}")
        for version, method, expected in cases:
            sent = forward(types[version], raw, method)
            received = types["v2"].FromString(sent)
            actual = received.shipping_fee_cents if received.HasField(FEE) else None
            wanted = expected[index]
            assert received.order_id == 104 and received.warehouse_id == 7
            assert actual == wanted, (version, method, fee, actual)
            assert total(received) == {None: 4780, 0: 3980, 500: 4480}[wanted]
            checks += 1
            changed += int(actual != fee)
            print(f"{version} {method:7s}  out={sent.hex(' '):20s} "
                  f"fee={show(actual):6s}  total={total(received)}")

    # Both inputs become indistinguishable to an implicit-presence intermediary.
    plain = types["v2"](order_id=104)
    free = types["v2"](order_id=104, shipping_fee_cents=0)
    assert plain.SerializeToString() != free.SerializeToString()
    assert (forward(types["v1"], plain.SerializeToString(), "binary") ==
            forward(types["v1"], free.SerializeToString(), "binary"))
    assert changed == 5
    print(f"\n{checks} round trips checked, {changed} changed the fee.")
    print("v1 maps explicit zero and absent to the same bytes.")


if __name__ == "__main__":
    main()
