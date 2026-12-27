# Return 1 + 2 + ... + 10
mov64 r0, 0
mov64 r1, 10
loop:
  add64 r0, r1
  sub64 r1, 1
  jne r1, 0, loop
exit
