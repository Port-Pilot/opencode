# Supplied-image backport prompts

Paste one whole prompt into Orchestrator, or run `python3 run_backports.py <instance-id>`.
Orchestrator pulls the named image if it is missing locally. The checksum is the expected Docker image ID.
Build commands are supplied only where the dataset records one. The run reports patched-target results;
official BackportBench before/after evaluation is separate.

## uaa_1237

```text
Backport 5eb43757d5a3a2c9e7aae1ef3d0b9b7e2a38851e onto cba30744018fe50dc23e6824a8d7e0a4453bd428 in
https://github.com/cloudfoundry/uaa.
Use local Docker image backportbench/uaa:1237 (image ID sha256:495616c57807e40f48d67384823239de28a52bed2eeb6c1f36b71cc855712f0f).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## tomcat_1084

```text
Backport 516bda676ac8d0284da3e0295a7df70391315360 onto 48450a50d34da1c7a36035fe10a4f69c9d8c6376 in
https://github.com/apache/tomcat.
Use local Docker image backportbench/tomcat:1084 (image ID sha256:f0cc857b680e0f6158ed851aea27900fa8060e67a1fe4d71bae726c7ccc28713).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## quarkus_700

```text
Backport d802748128cd1932279b7c334f3792d481814ef5 onto 3c8c772dda9ed99674c9d8a6cd9cb4635d1ce5a2 in
https://github.com/quarkusio/quarkus.
Use local Docker image backportbench/quarkus:700 (image ID sha256:2fc71d68055d463decbf0203971f191ba1983e9400a65ebe802f3ece2a333646).
Build command: mvn -B -o -ntp -Dmaven.test.skip=true package
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## tomcat_823

```text
Backport 506134f957a4be2c5b4a9334f7b3435fc954dbc1 onto 3202703e6d635e39b74262e81f0cb4bcbe2170dc in
https://github.com/apache/tomcat.
Use local Docker image backportbench/tomcat:823 (image ID sha256:8a24951f2bc010a4dc17c987a97e9c100e4fa11a25fdaf363f6f8588526a2c48).
Build command: ant deploy
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## tomcat_993

```text
Backport b5776d769bffeade865061bc8ecbeb2b56167b08 onto e664b6d6d3d71169b701649ad0dc4f140a7dfa92 in
https://github.com/apache/tomcat.
Use local Docker image backportbench/tomcat:993 (image ID sha256:7b1545682cca043e7f442a3b41eb9ad84c6b02a4a1027342c2d0d5bc98bfd0fb).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## tomcat_994

```text
Backport b5776d769bffeade865061bc8ecbeb2b56167b08 onto 2f65f1f9671ad17515ffe44c7d595971a4d774b6 in
https://github.com/apache/tomcat.
Use local Docker image backportbench/tomcat:994 (image ID sha256:b30d0f62c6b54d35fcf00637878fb5185dcc9b97a4620b608495a6bb026467f6).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## uaa_961

```text
Backport 2ca35f1723e039aa7d2318134b05d02e40072a18 onto 1c42cf7a8310ea507526202fc0c2e343857008e4 in
https://github.com/cloudfoundry/uaa.
Use local Docker image backportbench/uaa:961 (image ID sha256:65390a05021343dfc845227b120383b3f809a0d7b2a4280408bb99d86b0efadd).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## uaa_959

```text
Backport 2ca35f1723e039aa7d2318134b05d02e40072a18 onto 7db5e5846961e08295b1ef7af909f267eebe5da7 in
https://github.com/cloudfoundry/uaa.
Use local Docker image backportbench/uaa:959 (image ID sha256:8454b9956c3f41a87517a5736b28b0f931a65db45ab813d4970d921d82bebdf6).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## uaa_795

```text
Backport cded6164a3b90e791688a954069aea3cfde59b69 onto 0e8552c3b1e576b5c834e924c9c670fae472265d in
https://github.com/cloudfoundry/uaa.
Use local Docker image backportbench/uaa:795 (image ID sha256:54750df0eaff1062ce70b1961278d023779677803bca82008c2f702d89f6e120).
Build command: ./gradlew --offline --no-daemon assemble
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## xwiki-platform_966

```text
Backport 3d4dbb41f52d1a6e39835cfb1695ca6668605a39 onto 18758136560ce1ec55526551c2d036670176c33d in
https://github.com/xwiki/xwiki-platform.
Use local Docker image backportbench/xwiki-platform:966 (image ID sha256:09a7a6e22ec4844c4f70478931785fcd50efd47e104f70a441ac791d65228eb6).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_676

```text
Backport 84b2da5552e100ae3294f564f6c862fef8d0e693 onto 6d61860b22875f358fac83d903dc629897934815 in
https://github.com/django/django.
Use local Docker image backportbench/django:676 (image ID sha256:603cda0f6546667f6611130729d81c6badfe29abdfd5ca7d1ef1643ae05e6fbf).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_528

```text
Backport 0dc9c016fadb71a067e5a42be30164e3f96c0492 onto 3acf156be371b968b398062c28fe7a9449745a70 in
https://github.com/django/django.
Use local Docker image backportbench/django:528 (image ID sha256:a06315cb6130aa2d35aa36629bf11c147f4ab997c7bdbb717b0f943b471a599b).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_294

```text
Backport 316bc3fc9437c5960c24baceb93c73f1939711e4 onto 3bd43598f73832793401a586e87290e011723530 in
https://github.com/django/django.
Use local Docker image backportbench/django:294 (image ID sha256:e5f8452af8ace008d3e5834e8c6e00a112cc0d0c221eb701717f4b4cd1cb5d10).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_380

```text
Backport 6fa150b2f8b601668083042324c4add534143cb1 onto ab2f5f764a2f6db97e23cccd5c4f5abbb43d1caf in
https://github.com/django/django.
Use local Docker image backportbench/django:380 (image ID sha256:7dd0ee642c703f2f648648086e8a3f9bac862a39b71b08927d70811f857d5925).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_353

```text
Backport ae3535169af804352517b7fea94a42a1c9c4b762 onto b50be6857ca6779a190e8e42127512618d52591d in
https://github.com/django/django.
Use local Docker image backportbench/django:353 (image ID sha256:690817df5a63c59c63d36ccd29c7495d3c477947adc3b8bd4bdf441615c688ab).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## glance_555

```text
Backport 5191ed1879c5fd5b2694f922bcedec232f461088 onto 8bdb7ed9f5beaf816e7abba726904646bf3680dd in
https://github.com/openstack/glance.
Use local Docker image backportbench/glance:555 (image ID sha256:9959b18ca13f33235d4454c6800f462298524455cfa3e43bf054b54c3912b907).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_388

```text
Backport da051da8df5e69944745072611351d4cfc6435d5 onto 4d5e972a2c9f3e2f6ce115f7fbe44df8dd8612ef in
https://github.com/django/django.
Use local Docker image backportbench/django:388 (image ID sha256:f9912dcb09e268447352c6c12fb9c1c487910bcaf39a1344bd8397ac23116473).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_617

```text
Backport 2b31342cdf14fc20e07c43d258f1e7334ad664a6 onto dd68f319b365f6cb38c5a6c106faf4f6142d7d88 in
https://github.com/django/django.
Use local Docker image backportbench/django:617 (image ID sha256:88a643458915db81dd6cae94070cd078518839a0b920444110dd204bb5e94831).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## keystone_192

```text
Backport b6f0e26da0e2ab0892a5658da281a065e668637b onto 8fcc18c42bde2db34e4b29236dc2e971d40f146b in
https://github.com/openstack/keystone.
Use local Docker image backportbench/keystone:192 (image ID sha256:d63a898b1645935f33891fdd95efb36554e829b81b2bbce5bee54100d9ad87b1).
Build command: /opt/miniconda3/envs/testbed/bin/python setup.py sdist bdist_wheel
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## django_270

```text
Backport 5307ce565fbedb9cc27cbe7c757b41a00438d37c onto 30042d475bf084c6723c6217a21598d9247a9c41 in
https://github.com/django/django.
Use local Docker image backportbench/django:270 (image ID sha256:6d1722c5db1ac481182865cf4130027e6b71ab1ba319a729bf0ea0ea82f8e866).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## node-tar_162

```text
Backport b6162c7fafe797f856564ef37f4b82747f051455 onto d56f790bda9fea807dd80c5083f24771dbdd6eb1 in
https://github.com/isaacs/node-tar.
Use local Docker image backportbench/node-tar:162 (image ID sha256:0abef318188101a267c7246b8258c248ac853763c7892e8da4031b19994ee417).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## vite_31

```text
Backport ba5269cca81de3f5fbb0f49d58a1c55688043258 onto d0360c12476ccc61e9e78c500ed1bd74ed65a2cf in
https://github.com/vitejs/vite.
Use local Docker image backportbench/vite:31 (image ID sha256:857bb55c239f3cb113aac1c0f9f2b3d1e28e24d61a8396ac39946384591befd2).
Build command: pnpm run build
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## qs_94

```text
Backport 8b4cc14cda94a5c89341b77e5fe435ec6c41be2d onto 4e312c487def80b879d5359e0d1991ce17685191 in
https://github.com/ljharb/qs.
Use local Docker image backportbench/qs:94 (image ID sha256:9ff2b4ea366475bffea42d109871ac971285ac06b0de0bace9cbea8827f74f3d).
Build command: npm run dist && npm pack --ignore-scripts --pack-destination /tmp/artifacts
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## socket.io-parser_145

```text
Backport b5d0cb7dc56a0601a09b056beaeeb0e43b160050 onto 6a59237ed03f91e507e954333d63d19f3db534c6 in
https://github.com/socketio/socket.io-parser.
Use local Docker image backportbench/socket.io-parser:145 (image ID sha256:66078bb9df96a3b1147eefb66e8b39f22be4654e649bcc9c6a575ef1ea57f7da).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## qs_95

```text
Backport 8b4cc14cda94a5c89341b77e5fe435ec6c41be2d onto cd1874eb179950de3f5b32e708b4a3a2d0619501 in
https://github.com/ljharb/qs.
Use local Docker image backportbench/qs:95 (image ID sha256:cfafb8540ac29eb94fcdcdc7efd8c91ea73f92887d3ce681948829720c00d6a0).
Build command: npm run dist && npm pack --ignore-scripts --pack-destination /tmp/artifacts
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## node-tar_24

```text
Backport 875a37e3ec031186fc6599f6807341f56c584598 onto bb93ba243746f705092905da1955ac3b0509ba1e in
https://github.com/isaacs/node-tar.
Use local Docker image backportbench/node-tar:24 (image ID sha256:9708b4a15df60ba6356173003b32ac18fccfdb3c69de4b0d0317c768f022519d).
Build command: npm pack --ignore-scripts --pack-destination /tmp/artifacts
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## socket.io-parser_71

```text
Backport 3b78117bf6ba7e99d7a5cfc1ba54d0477554a7f3 onto 4b3c191bc411578099c8dd35499d8c7a75860192 in
https://github.com/socketio/socket.io-parser.
Use local Docker image backportbench/socket.io-parser:71 (image ID sha256:7f6cb96fcda8e3e15a602b7c6053361b730ea8c76ccbbc96b0df16677741fbaf).
Build command: npm pack --ignore-scripts --pack-destination /tmp/artifacts
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## socket.io-parser_72

```text
Backport 3b78117bf6ba7e99d7a5cfc1ba54d0477554a7f3 onto cd11e38e1a3e2146617bc586f86512605607b212 in
https://github.com/socketio/socket.io-parser.
Use local Docker image backportbench/socket.io-parser:72 (image ID sha256:7fcb1d8ad1c4ba36147927332528c23d8af6c1455d84ce90831bc1f9f1d80690).
Build command: npm pack --ignore-scripts --pack-destination /tmp/artifacts
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## node-tar_130

```text
Backport b0c58433c22f5e7fe8b1c76373f27e3f81dcd4c8 onto 9fc84b9c596c3589d4c1ab050843de0eafb002e8 in
https://github.com/isaacs/node-tar.
Use local Docker image backportbench/node-tar:130 (image ID sha256:64dc0d90b4a490cc17f7aae5ae1cf983e7b99f3f9509af399edeec3f543fb416).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```

## node-tar_155

```text
Backport 3aaf19b2501bbddb145d92b3322c80dcaed3c35f onto 9bf70a8cf725c3af5fe2270f1e5d2e06d1559b93 in
https://github.com/isaacs/node-tar.
Use local Docker image backportbench/node-tar:155 (image ID sha256:2950fd6f2bbb19390672c94bfac8d40a36ddeca549595c9cab4369dcde590e48).
Verify the target build and ask AutoAuditor for focused tests of the patched target.
```
