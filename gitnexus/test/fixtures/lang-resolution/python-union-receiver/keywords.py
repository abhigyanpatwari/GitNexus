# Argument binding on a union receiver. Every function calls a member that both arms inherit from
# Base. `binds_*` calls are accepted by python3.13 inspect.signature(member).bind(...) and are linked;
# `refused_*` calls raise TypeError there and stay unlinked. Generated from that oracle.
class Base:
    def m0(self): pass
    def m1(self, a): pass
    def m2(self, a, b=1): pass
    def m3(self, a, /, b=1): pass
    def m4(self, *args): pass
    def m5(self, **kw): pass
    def m6(self, *, mode): pass
    def m7(self, *, mode=0): pass
    def m8(self, a, *args, flag, **kw): pass
    def m9(self, a, b, /, c, *, d, e=1): pass
    def m10(self, *args, key): pass
class A(Base): pass
class B(Base): pass

def binds_0(x: A | B): return x.m0()
def refused_0(x: A | B): return x.m0(1)
def refused_1(x: A | B): return x.m0(1, 2)
def refused_2(x: A | B): return x.m0(1, 2, 3)
def binds_1(x: A | B): return x.m1(1)
def binds_2(x: A | B): return x.m1(a=1)
def refused_3(x: A | B): return x.m1()
def refused_4(x: A | B): return x.m1(1, 2)
def refused_5(x: A | B): return x.m1(1, 2, 3)
def binds_3(x: A | B): return x.m2(1)
def binds_4(x: A | B): return x.m2(1, 2)
def binds_5(x: A | B): return x.m2(a=1)
def refused_6(x: A | B): return x.m2()
def refused_7(x: A | B): return x.m2(1, 2, 3)
def refused_8(x: A | B): return x.m2(b=2)
def binds_6(x: A | B): return x.m3(1)
def binds_7(x: A | B): return x.m3(1, 2)
def binds_8(x: A | B): return x.m3(1, b=2)
def refused_9(x: A | B): return x.m3()
def refused_10(x: A | B): return x.m3(1, 2, 3)
def refused_11(x: A | B): return x.m3(a=1)
def binds_9(x: A | B): return x.m4()
def binds_10(x: A | B): return x.m4(1)
def binds_11(x: A | B): return x.m4(1, 2)
def refused_12(x: A | B): return x.m4(a=1)
def refused_13(x: A | B): return x.m4(b=2)
def refused_14(x: A | B): return x.m4(mode=1)
def binds_12(x: A | B): return x.m5()
def binds_13(x: A | B): return x.m5(a=1)
def binds_14(x: A | B): return x.m5(b=2)
def refused_15(x: A | B): return x.m5(1)
def refused_16(x: A | B): return x.m5(1, 2)
def refused_17(x: A | B): return x.m5(1, 2, 3)
def binds_15(x: A | B): return x.m6(mode=1)
def refused_18(x: A | B): return x.m6()
def refused_19(x: A | B): return x.m6(1)
def refused_20(x: A | B): return x.m6(1, 2)
def binds_16(x: A | B): return x.m7()
def binds_17(x: A | B): return x.m7(mode=1)
def refused_21(x: A | B): return x.m7(1)
def refused_22(x: A | B): return x.m7(1, 2)
def refused_23(x: A | B): return x.m7(1, 2, 3)
def binds_18(x: A | B): return x.m8(1, flag=2)
def binds_19(x: A | B): return x.m8(1, 2, 3, flag=1, z=2)
def binds_20(x: A | B): return x.m8(a=1, flag=2)
def refused_24(x: A | B): return x.m8()
def refused_25(x: A | B): return x.m8(1)
def refused_26(x: A | B): return x.m8(1, 2)
def binds_21(x: A | B): return x.m9(1, 2, c=3, d=4)
def refused_27(x: A | B): return x.m9()
def refused_28(x: A | B): return x.m9(1)
def refused_29(x: A | B): return x.m9(1, 2)
def binds_22(x: A | B): return x.m10(key=1)
def binds_23(x: A | B): return x.m10(1, key=2)
def refused_30(x: A | B): return x.m10()
def refused_31(x: A | B): return x.m10(1)
def refused_32(x: A | B): return x.m10(1, 2)


# Chained calls start at the same position; each member keeps its own arguments.
class Chain:
    def first(self, *, k): return self
    def second(self, *, z): return self
class ChainA(Chain): pass
class ChainB(Chain): pass
def binds_chain(x: ChainA | ChainB): return x.first(k=1).second(z=2)
def refused_chain(x: ChainA | ChainB): return x.first(z=1).second(k=2)
